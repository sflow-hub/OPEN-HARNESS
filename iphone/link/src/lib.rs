//! Only called by PairedPhone's serial queue. The private key never enters the web view.
use open_harness_link::Client;
use std::{
    ffi::{CStr, CString, c_char},
    ptr,
    sync::OnceLock,
};
use tokio::runtime::{Builder, Runtime};
fn runtime() -> Option<&'static Runtime> {
    static RT: OnceLock<Option<Runtime>> = OnceLock::new();
    RT.get_or_init(|| {
        Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()
            .ok()
    })
    .as_ref()
}

/// # Safety
/// seed points to 32 bytes. address and any non-null nonce are NUL-terminated UTF8 strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_link_new(
    seed: *const [u8; 32],
    address: *const c_char,
    port: u16,
    nonce: *const c_char,
) -> *mut Client {
    let run = || {
        let seed = unsafe { seed.as_ref() }?;
        let address = unsafe { CStr::from_ptr(address) }.to_str().ok()?;
        let bridge = if nonce.is_null() {
            if port != 0 {
                return None;
            }
            None
        } else {
            Some((port, unsafe { CStr::from_ptr(nonce) }.to_str().ok()?))
        };
        runtime()?
            .block_on(Client::connect_via(seed, address, bridge))
            .ok()
    };
    run().map_or(ptr::null_mut(), |x| Box::into_raw(Box::new(x)))
}
/// # Safety
/// p is uniquely borrowed and json is a NUL-terminated JSON string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_link_call(p: *mut Client, json: *const c_char) -> *mut c_char {
    let run = || {
        let client = unsafe { p.as_mut() }?;
        let request = unsafe { CStr::from_ptr(json) }.to_bytes();
        let value = runtime()?.block_on(client.call(request)).ok()?;
        CString::new(value).ok()
    };
    run().map_or(ptr::null_mut(), CString::into_raw)
}
/// # Safety
/// p must be the result of oh_link_call, freed exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_link_response_free(p: *mut c_char) {
    if !p.is_null() {
        drop(unsafe { CString::from_raw(p) })
    }
}
/// # Safety
/// p must be the result of oh_link_new, freed exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oh_link_free(p: *mut Client) {
    if !p.is_null() {
        drop(unsafe { Box::from_raw(p) })
    }
}
