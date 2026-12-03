//! Private Serve targets this socket. It has no coordinator or dashboard routes.
use crate::{App, phone};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::ffi::OsStrExt,
    os::unix::fs::{FileTypeExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};
use tokio::{net::UnixListener, process::Command};
use uuid::Uuid;

const PORT: u16 = 9443;
static INSTANCE: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());
static SETUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn socket_path(root: &Path) -> PathBuf {
    let normal = root.join("phone.sock");
    let bytes = normal.as_os_str().as_bytes();
    if bytes.len() < 96
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"/_.-".contains(b))
    {
        return normal;
    }
    // A stable, short path survives coordinator restarts and avoids URL-escaping a Serve target.
    let key = format!("{:x}", Sha256::digest(root.as_os_str().as_bytes()));
    Path::new("/tmp")
        .join(format!(
            "open-harness-phone-{}-{}",
            unsafe { libc::geteuid() },
            &key[..24]
        ))
        .join("phone.sock")
}
async fn rpc(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let key = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| phone::valid_peer(v));
    let Some(key) = key else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"ok":false,"status":401,"error":"A phone credential is required."})),
        );
    };
    // Store the fingerprint, never the device credential. An identity supplied in the body is ignored.
    let peer = format!("{:x}", Sha256::digest(key.as_bytes()));
    match phone::dispatch(&app, &peer, &input) {
        Ok(value) => (StatusCode::OK, Json(json!({"ok":true,"value":value}))),
        Err(e) => (
            e.status,
            Json(
                json!({"ok":false,"status":e.status.as_u16(),"error": if e.status.is_server_error() {"The coordinator could not complete the request."} else {e.body["error"].as_str().unwrap_or("Request failed.")}}),
            ),
        ),
    }
}
pub async fn listen(app: App) -> Result<()> {
    let path = socket_path(&app.root);
    crate::server::state_dir(path.parent().context("Missing phone socket directory")?)?;
    if let Ok(meta) = fs::symlink_metadata(&path) {
        ensure!(
            meta.file_type().is_socket(),
            "A file occupies the phone socket path."
        );
        fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    let mut stop = app.shutdown.subscribe();
    let router = Router::new()
        .route("/phone/instance", get(|| async { INSTANCE.as_str() }))
        .route("/phone/request", post(rpc))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .with_state(app);
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = stop.wait_for(|s| *s).await;
        })
        .await?;
    Ok(())
}

async fn tailscale(args: &[&str]) -> Result<Vec<u8>> {
    let app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    let cli = if std::path::Path::new(app).is_file() {
        app
    } else {
        "tailscale"
    };
    let output = tokio::time::timeout(Duration::from_secs(10), Command::new(cli).args(args)
        .stdin(Stdio::null()).kill_on_drop(true).output()).await
        .context("Tailscale timed out. Check that Serve and HTTPS are enabled in your Tailscale admin console, then retry.")?
        .context("Install Tailscale on this Mac, open it and sign in, then retry.")?;
    ensure!(
        output.status.success(),
        "Tailscale could not complete this step. Connect the Mac to Tailscale, enable HTTPS and allow Serve for this Mac in your tailnet, then retry."
    );
    Ok(output.stdout)
}

#[derive(Debug)]
pub struct ServePermission(pub String);
impl std::fmt::Display for ServePermission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Tailscale could not configure private HTTPS. Check that your network permits Serve for this Mac.")
    }
}
impl std::error::Error for ServePermission {}

fn serves_port(value: &Value, port: &str) -> bool {
    value["TCP"].get(port).is_some()
        || value["Web"].as_object().is_some_and(|hosts| {
            hosts
                .keys()
                .any(|host| host.rsplit_once(':').is_some_and(|(_, n)| n == port))
        })
}
pub async fn endpoint(app: &App, configure: bool) -> Result<String> {
    let _guard = SETUP.lock().await;
    let status: Value = serde_json::from_slice(&tailscale(&["status", "--json"]).await?)?;
    ensure!(
        status["BackendState"] == "Running",
        "Open Tailscale on this Mac and sign in."
    );
    let dns = status["Self"]["DNSName"]
        .as_str()
        .unwrap_or("")
        .trim_end_matches('.');
    ensure!(
        dns.ends_with(".ts.net")
            && dns
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')),
        "Enable MagicDNS and HTTPS in your Tailscale admin console."
    );
    let authority = format!("{dns}:{PORT}");
    let origin = format!("https://{authority}");
    let config: Value = serde_json::from_slice(&tailscale(&["serve", "status", "--json"]).await?)?;
    let socket = socket_path(&app.root);
    ensure!(
        fs::symlink_metadata(&socket).is_ok_and(|m| m.file_type().is_socket()),
        "The private phone listener is unavailable. Reopen Open Harness and retry."
    );
    let target = format!("unix:{}", socket.display());
    let port = PORT.to_string();
    ensure!(
        config["AllowFunnel"][&authority] != true,
        "This port is shared publicly. Remove its Funnel configuration before pairing."
    );
    let handlers = &config["Web"][&authority]["Handlers"];
    let owns =
        handlers["/"]["Proxy"] == target && handlers.as_object().is_some_and(|h| h.len() == 1);
    let foreground = config["Foreground"]
        .as_object()
        .is_some_and(|sessions| sessions.values().any(|cfg| serves_port(cfg, &port)));
    ensure!(
        !foreground,
        "A foreground Tailscale service is already using the phone port."
    );
    if !owns {
        ensure!(
            configure,
            "Configure private HTTPS for this workspace again."
        );
        ensure!(
            !serves_port(&config, &port),
            "Another service uses the phone port in Tailscale. Its configuration was preserved."
        );
        if let Err(e) = tailscale(&["serve", "--bg", "--https=9443", &target]).await {
            if let Some(id) = status["Self"]["ID"].as_str().filter(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }) {
                return Err(ServePermission(id.to_owned()).into());
            }
            return Err(e);
        }
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(6))
        .build()?;
    let response = client.get(format!("{origin}/phone/instance")).send().await
        .context("Private HTTPS is not reachable yet. Check Tailscale and HTTPS certificate approval, then retry.")?;
    ensure!(
        response.status().is_success() && response.text().await? == *INSTANCE,
        "Private HTTPS did not reach this workspace. Check the Serve target and retry."
    );
    Ok(origin)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_socket_is_short_stable_and_distinct() {
        let long = PathBuf::from("/Users/A long name").join("a".repeat(110));
        let short = socket_path(&long);
        assert!(short.as_os_str().as_bytes().len() < 96);
        assert_eq!(socket_path(&long), short);
        assert_ne!(socket_path(&long.join("b")), short);
        assert_eq!(
            socket_path(Path::new("/tmp/work")),
            Path::new("/tmp/work/phone.sock")
        );
    }

    #[test]
    fn preserves_existing_serve_ports() {
        assert!(serves_port(&json!({"TCP":{"9443":{"HTTPS":true}}}), "9443"));
        assert!(serves_port(
            &json!({"Web":{"other.ts.net:9443":{"Handlers":{}}}}),
            "9443"
        ));
        assert!(!serves_port(&json!({"TCP":{"443":{"HTTPS":true}}}), "9443"));
    }
}
