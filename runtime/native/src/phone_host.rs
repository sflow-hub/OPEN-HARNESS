use crate::{App, phone};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, watch},
};

struct Live {
    id: String,
    close: mpsc::UnboundedSender<String>,
}
static LIVE: Mutex<Option<Live>> = Mutex::new(None);
pub fn endpoint() -> Option<String> {
    LIVE.lock().ok()?.as_ref().map(|live| live.id.clone())
}
pub fn close_peer(peer: &str) {
    if let Some(live) = LIVE.lock().unwrap().as_ref() {
        let _ = live.close.send(peer.to_owned());
    }
}
fn identity(root: &Path) -> Result<String> {
    let path = root.join("phone-identity.key");
    if !path.try_exists()? {
        let mut seed = [0u8; 32];
        openssl::rand::rand_bytes(&mut seed)?;
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(&seed)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(&path)?;
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
        "Phone identity requires owner-only access"
    );
    let mut seed = Vec::new();
    file.take(33).read_to_end(&mut seed)?;
    ensure!(seed.len() == 32, "Invalid desktop identity");
    Ok(seed.iter().map(|b| format!("{b:02x}")).collect())
}
async fn frame(input: &mut tokio::process::ChildStdin, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value)?;
    bytes.push(b'\n');
    tokio::time::timeout(Duration::from_secs(5), input.write_all(&bytes)).await??;
    Ok(())
}
async fn serve_child(app: &App, stop: &mut watch::Receiver<bool>) -> Result<()> {
    let exe = std::env::current_exe()?.with_file_name("open-harness-phone-link");
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for key in ["HOME", "TMPDIR", "LANG", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let mut child = cmd.spawn().context("Start the bundled phone link helper")?;
    let mut input = child.stdin.take().context("Missing input pipe")?;
    let mut output = BufReader::new(child.stdout.take().context("Missing output pipe")?);
    frame(
        &mut input,
        json!({"type":"init","secret":identity(&app.root)?}),
    )
    .await?;
    let (closer, mut closes) = mpsc::unbounded_channel();
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    let mut buf = Vec::new();
    loop {
        let mut limited = (&mut output).take((132 * 1024 - buf.len()) as u64);
        tokio::select! {
            _ = stop.changed() => break,
            _ = tick.tick() => if !phone::enabled(app) {break},
            Some(peer) = closes.recv() => frame(&mut input,json!({"type":"close","peer":peer})).await?,
            read = limited.read_until(b'\n', &mut buf) => {
                ensure!(read? > 0 && buf.ends_with(b"\n"), "Invalid helper frame");
                let item:Value=serde_json::from_slice(&buf)?;
                buf.clear();
                match item["type"].as_str() {
                    Some("ready") => {
                        let id=item["desktop"].as_str().context("Missing endpoint")?;
                        ensure!(id.len()==64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "Invalid endpoint");
                        *LIVE.lock().unwrap()=Some(Live{id:id.to_owned(),close:closer.clone()});
                    }
                    Some("call") => {
                        let peer=item["peer"].as_str().context("Missing peer")?;
                        let id=item["id"].as_u64().context("Missing frame id")?;
                        let response=match phone::dispatch(app,peer,&item["request"]) {
                            Ok(value)=>json!({"type":"reply","id":id,"ok":true,"value":value}),
                            Err(e)=>json!({"type":"reply","id":id,"ok":false,"status":e.status.as_u16(),"error":if e.status.is_server_error() {"The coordinator could not complete the request.".to_owned()} else {e.to_string()}}),
                        };
                        frame(&mut input,response).await?;
                    }
                    _=>anyhow::bail!("Invalid helper operation"),
                }
            }
        }
    }
    drop(input);
    child.kill().await.ok();
    Ok(())
}
pub async fn supervise(app: App, mut stop: watch::Receiver<bool>) {
    while !*stop.borrow() {
        if phone::enabled(&app) {
            let result = serve_child(&app, &mut stop).await;
            *LIVE.lock().unwrap() = None;
            if let Err(err) = result {
                eprintln!("Remote access unavailable: {err}");
            }
        }
        if *stop.borrow() {
            break;
        }
        tokio::select! {_=stop.changed()=>break,_=tokio::time::sleep(Duration::from_secs(1))=>{}}
    }
}
