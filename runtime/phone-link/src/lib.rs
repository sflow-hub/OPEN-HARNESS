//! Synchronous C boundary for the iPhone's private background queue.
use iroh::{
    Endpoint, EndpointId, SecretKey,
    endpoint::{Connection, presets},
};
use std::{
    ffi::{CStr, CString, c_char},
    sync::Mutex,
    time::Duration,
};
use tokio::{runtime::Runtime, time::timeout};

const ALPN: &[u8] = b"open-harness/phone/1";
#[derive(Default)]
struct Link {
    endpoint: Option<Endpoint>,
    connection: Option<Connection>,
    previous_failure: bool,
}

pub struct Phone {
    runtime: Runtime,
    key: SecretKey,
    desktop: EndpointId,
    link: Mutex<Link>,
}

/// # Safety
/// seed points to 32 readable bytes and desktop to a terminated UTF-8 endpoint ID.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_phone_new(seed: *const u8, desktop: *const c_char) -> *mut Phone {
    if seed.is_null() || desktop.is_null() {
        return std::ptr::null_mut();
    }
    let seed = unsafe { *seed.cast::<[u8; 32]>() };
    let Some(desktop) = unsafe { CStr::from_ptr(desktop) }
        .to_str()
        .ok()
        .and_then(|s| s.parse().ok())
    else {
        return std::ptr::null_mut();
    };
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    else {
        return std::ptr::null_mut();
    };
    Box::into_raw(Box::new(Phone {
        runtime,
        key: SecretKey::from_bytes(&seed),
        desktop,
        link: Mutex::default(),
    }))
}
fn string(text: String) -> *mut c_char {
    CString::new(text).unwrap_or_default().into_raw()
}
/// # Safety
/// phone must be a live handle returned by oh_phone_new.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_phone_id(phone: *const Phone) -> *mut c_char {
    unsafe { phone.as_ref() }
        .map(|p| string(p.key.public().to_string()))
        .unwrap_or(std::ptr::null_mut())
}
/// # Safety
/// phone must remain alive for the call. request points to a terminated JSON string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_phone_call(phone: *const Phone, request: *const c_char) -> *mut c_char {
    let Some(phone) = (unsafe { phone.as_ref() }) else {
        return std::ptr::null_mut();
    };
    if request.is_null() {
        return std::ptr::null_mut();
    }
    let bytes = unsafe { CStr::from_ptr(request) }.to_bytes();
    if bytes.len() > 128 * 1024 {
        return std::ptr::null_mut();
    }
    let Ok(mut link) = phone.link.lock() else {
        return std::ptr::null_mut();
    };
    let result = phone
        .runtime
        .block_on(timeout_call(phone, &mut link, bytes));
    match result {
        Ok(s) => {
            link.previous_failure = false;
            string(s)
        }
        Err(_) => {
            if let Some(c) = link.connection.take() {
                c.close(0u8.into(), b"reconnect");
            }
            phone.runtime.block_on(async {
                if link.previous_failure {
                    if let Some(endpoint) = link.endpoint.take() {
                        let _ = timeout(Duration::from_secs(2), endpoint.close()).await;
                    }
                    link.previous_failure = false;
                } else {
                    if let Some(endpoint) = &link.endpoint {
                        let _ = timeout(Duration::from_secs(1), endpoint.network_change()).await;
                    }
                    link.previous_failure = true;
                }
            });
            std::ptr::null_mut()
        }
    }
}
async fn timeout_call(phone: &Phone, link: &mut Link, bytes: &[u8]) -> anyhow::Result<String> {
    timeout(Duration::from_secs(22), async {
        if link.endpoint.is_none() {
            link.endpoint = Some(
                Endpoint::builder(presets::N0)
                    .secret_key(phone.key.clone())
                    .bind()
                    .await?,
            );
        }
        if link
            .connection
            .as_ref()
            .is_none_or(|c| c.close_reason().is_some())
        {
            link.connection = Some(
                link.endpoint
                    .as_ref()
                    .unwrap()
                    .connect(phone.desktop, ALPN)
                    .await?,
            );
        }
        let (mut send, mut recv) = link.connection.as_ref().unwrap().open_bi().await?;
        send.write_all(bytes).await?;
        send.finish()?;
        Ok(String::from_utf8(recv.read_to_end(4 * 1024 * 1024).await?)?)
    })
    .await?
}
/// # Safety
/// The pointer must be returned by oh_phone_id or oh_phone_call and freed exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_phone_string_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) });
    }
}
/// # Safety
/// The handle must be returned by oh_phone_new, unused by other threads, and freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_phone_free(ptr: *mut Phone) {
    if ptr.is_null() {
        return;
    }
    let mut p = unsafe { Box::from_raw(ptr) };
    if let Ok(link) = p.link.get_mut() {
        if let Some(c) = link.connection.take() {
            c.close(0u8.into(), b"forgotten");
        }
        if let Some(e) = link.endpoint.take() {
            p.runtime.block_on(async {
                let _ = timeout(Duration::from_secs(2), e.close()).await;
            });
        }
    }
}
