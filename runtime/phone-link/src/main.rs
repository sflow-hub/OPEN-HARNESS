use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, SecretKey,
    endpoint::{Connection, presets},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Semaphore, mpsc, oneshot},
    time::timeout,
};

const ALPN: &[u8] = b"open-harness/phone/1";
const MAX_REQUEST: usize = 128 * 1024;
const MAX_REPLY: usize = 4 * 1024 * 1024;
const WAIT: Duration = Duration::from_secs(25);
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;
type Connections = Arc<Mutex<HashMap<usize, Connection>>>;

async fn handle(
    connection: Connection,
    pending: Pending,
    out: mpsc::Sender<Value>,
    next: Arc<AtomicU64>,
) -> Result<()> {
    let peer = connection.remote_id().to_string();
    // Serialize work per connection. The parent authenticates each individual action.
    let mut idle = Duration::from_secs(12);
    loop {
        let (mut send, mut recv) = timeout(idle, connection.accept_bi()).await??;
        idle = Duration::from_secs(75);
        let bytes = timeout(WAIT, recv.read_to_end(MAX_REQUEST)).await??;
        let request: Value = serde_json::from_slice(&bytes)?;
        ensure!(request.is_object(), "Expected an object");
        let id = next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(id, tx);
        let response = timeout(WAIT, async {
            out.send(json!({"type":"call","id":id,"peer":peer,"request":request}))
                .await
                .ok()?;
            rx.await.ok()
        })
        .await
        .ok()
        .flatten();
        pending.lock().unwrap().remove(&id);
        let reply = response.context("Coordinator unavailable")?;
        let encoded = serde_json::to_vec(&reply)?;
        ensure!(encoded.len() <= MAX_REPLY, "Response too large");
        timeout(WAIT, send.write_all(&encoded)).await??;
        send.finish()?;
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut reader = BufReader::new(tokio::io::stdin()).lines();
    let init: Value = serde_json::from_str(
        &reader
            .next_line()
            .await?
            .context("Missing initialization")?,
    )?;
    ensure!(init["type"] == "init", "Missing initialization");
    let seed: SecretKey = init["secret"]
        .as_str()
        .context("Missing identity")?
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid identity"))?;
    let endpoint = Endpoint::builder(presets::N0)
        .secret_key(seed)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?;
    let (out, mut frames) = mpsc::channel::<Value>(32);
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(frame) = frames.recv().await {
            let mut data = serde_json::to_vec(&frame)?;
            data.push(b'\n');
            stdout.write_all(&data).await?;
            stdout.flush().await?;
        }
        Ok::<_, anyhow::Error>(())
    });
    out.send(json!({"type":"ready","desktop":endpoint.id().to_string()}))
        .await?;
    let pending: Pending = Default::default();
    let clients: Connections = Default::default();
    let next = Arc::new(AtomicU64::new(1));
    let slots = Arc::new(Semaphore::new(24));
    loop {
        tokio::select! {
            line = reader.next_line() => {
                let Some(line) = line? else { break };
                let frame: Value = serde_json::from_str(&line)?;
                match frame["type"].as_str() {
                    Some("close") => {
                        if let Some(peer) = frame["peer"].as_str() {
                            for connection in clients.lock().unwrap().values().filter(|c| c.remote_id().to_string() == peer) {
                                connection.close(1u8.into(), b"access changed");
                            }
                        }
                    }
                    Some("reply") => {
                        if let Some(tx) = frame["id"].as_u64().and_then(|id| pending.lock().unwrap().remove(&id)) {
                            let reply = if frame["ok"] == true {json!({"ok":true,"value":frame["value"]})}
                                else {json!({"ok":false,"error":frame["error"],"status":frame["status"]})};
                            let _ = tx.send(reply);
                        }
                    }
                    _ => anyhow::bail!("Unknown coordinator message"),
                }
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else {break};
                let Ok(slot) = slots.clone().try_acquire_owned() else {incoming.refuse();continue};
                let (clients,pending,out,next) = (clients.clone(),pending.clone(),out.clone(),next.clone());
                tokio::spawn(async move {
                    let _slot = slot;
                    if let Ok(Ok(conn)) = timeout(WAIT, async {incoming.await}).await {
                        let id = conn.stable_id();
                        clients.lock().unwrap().insert(id,conn.clone());
                        let _ = handle(conn.clone(),pending,out,next).await;
                        clients.lock().unwrap().remove(&id);
                        conn.close(0u8.into(), b"session ended");
                    }
                });
            }
        }
    }
    endpoint.close().await;
    writer.abort();
    Ok(())
}
