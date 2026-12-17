//! Optional, phone-only local discovery. The coordinator dashboard never listens on the LAN.
use crate::{ApiError, App, machines, now, phone, profiles};
use anyhow::{Result, ensure};
use axum::http::StatusCode;
use open_harness_link::{
    self as link,
    iroh::{
        Endpoint,
        endpoint::{Connection, IncomingAddr},
    },
};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    sync::Semaphore,
    time::{sleep, timeout},
};

const ACTIVE: &str = "SELECT relay FROM nearby_settings WHERE enabled=1 AND (expires>unixepoch() OR EXISTS(SELECT 1 FROM phone_peers JOIN phone_access USING(peer) WHERE nearby AND state='paired'))";
fn active(app: &App) -> Option<bool> {
    app.lock()
        .query_row(ACTIVE, [], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}
pub fn configure(app: &App, action: &str, run: &str, peer: &str) -> Result<(), ApiError> {
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT OR IGNORE INTO nearby_settings(id) VALUES(1)", [])?;
    let action = if action == "continue" {
        let count:i64=tx.query_row("SELECT count(*) FROM phone_access JOIN phone_peers USING(peer) WHERE nearby AND state='paired'",[],|r|r.get(0))?;
        if count == 1 {
            if tx.execute("UPDATE phone_access SET handoff=? WHERE nearby AND peer IN (SELECT peer FROM phone_peers WHERE state='paired') AND EXISTS(SELECT 1 FROM runs WHERE id=?) AND EXISTS(SELECT 1 FROM nearby_settings WHERE enabled)",params![run,run])?!=1{
                return Err(ApiError::conflict("Resume nearby access and try again."));
            }
            tx.commit()?;
            return Ok(());
        }
        if count > 1 {
            return Err(ApiError::conflict(
                "Open Chats on your preferred iPhone and select this conversation.",
            ));
        }
        "begin"
    } else {
        action
    };
    match action {
        "begin"|"cancel"|"stop"=>{
            if !run.is_empty()&&!tx.query_row("SELECT EXISTS(SELECT 1 FROM runs WHERE id=?)",[run],|r|r.get::<_,bool>(0))?{return Err(ApiError::bad("Open the chat again."))}
            tx.execute("DELETE FROM phone_peers WHERE state='pending' AND peer IN (SELECT peer FROM phone_access WHERE nearby)",[])?;
            tx.execute("UPDATE nearby_settings SET enabled=CASE ?1 WHEN 'stop' THEN 0 WHEN 'begin' THEN 1 ELSE enabled END,expires=CASE WHEN ?1='begin' THEN unixepoch()+300 ELSE 0 END,handoff=NULLIF(?2,''),problem=NULL,relay=CASE WHEN ?1='stop' THEN 0 ELSE relay END",params![action,run])?;
        }
        "resume"=>{tx.execute("UPDATE nearby_settings SET enabled=1",[])?;}
        "away"|"local"=>{
            if tx.execute("UPDATE nearby_settings SET relay=? WHERE enabled AND EXISTS(SELECT 1 FROM phone_peers JOIN phone_access USING(peer) WHERE nearby AND state='paired')",[action=="away"])?==0{return Err(ApiError::conflict("Pair a nearby iPhone first."))}
        }
        "allow"|"restrict"=>{
            if tx.execute("INSERT INTO phone_access(peer,nearby,approvals) SELECT peer,0,?2 FROM phone_peers WHERE peer=?1 AND state='paired' ON CONFLICT(peer) DO UPDATE SET approvals=excluded.approvals",params![peer,action=="allow"])?==0{return Err(ApiError::missing("Choose a paired phone."))}
        }
        _=>return Err(ApiError::bad("Unknown device setting."))
    }
    tx.commit()?;
    Ok(())
}
pub fn info(app: &App) -> Value {
    app.lock().query_row("SELECT enabled,expires>unixepoch(),relay,service,problem,handoff,expires FROM nearby_settings WHERE id=1",[],|r|Ok(json!({
        "enabled":r.get::<_,bool>(0)?,"open":r.get::<_,bool>(1)?,"relay":r.get::<_,bool>(2)?,
        "service":r.get::<_,Option<String>>(3)?,"problem":r.get::<_,Option<String>>(4)?,"handoff":r.get::<_,Option<String>>(5)?,"expires":r.get::<_,i64>(6)?
    }))).unwrap_or(Value::Null)
}
fn deny() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "Pair this iPhone from Devices on the Mac.",
    )
}
fn request(
    app: &App,
    peer: &str,
    code: &str,
    req: &Value,
    local: bool,
    relay: Option<&str>,
) -> Result<Value, ApiError> {
    let obj = req.as_object().ok_or_else(deny)?;
    let action = req["action"].as_str().ok_or_else(deny)?;
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    let (window, away) = tx
        .query_row(
            "SELECT expires>unixepoch(),relay FROM nearby_settings WHERE enabled=1",
            [],
            |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?
        .ok_or_else(deny)?;
    if !local && !away {
        return Err(deny());
    }
    let row=tx.query_row("SELECT state,approvals,handoff FROM phone_peers JOIN phone_access USING(peer) WHERE peer=? AND nearby=1",[peer],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
    let (state, approvals, handoff) = row.unwrap_or_default();
    let response = match action {
        "nearbyPair" => {
            // One comparison per window. A second connection cannot replace a displayed number.
            if !local || !window || !state.is_empty() {
                return Err(deny());
            }
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM phone_access JOIN phone_peers USING(peer) WHERE nearby AND state='pending') OR (SELECT count(*) FROM phone_peers WHERE state!='revoked')>=16",[],|r|r.get::<_,bool>(0))?{
                return Err(ApiError::conflict("Another phone is waiting. Cancel on the Mac and try again."));
            }
            tx.execute("INSERT INTO phone_peers(peer,name,state,created_at,updated_at) VALUES(?1,'iPhone','pending',?2,?2)",params![peer,now()])?;
            tx.execute("INSERT INTO phone_access(peer,nearby,comparison,handoff) SELECT ?,1,?,handoff FROM nearby_settings",params![peer,code])?;
            json!({"state":"pending","connected":false})
        }
        "cancelPairing" if state == "pending" => {
            tx.execute(
                "DELETE FROM phone_peers WHERE peer=? AND state='pending'",
                [peer],
            )?;
            json!({"ok":true})
        }
        "opened" if state == "paired" => {
            let id = req["id"].as_str().ok_or_else(deny)?;
            tx.execute(
                "UPDATE phone_access SET handoff=NULL WHERE peer=? AND handoff=?",
                params![peer, id],
            )?;
            json!({"ok":true})
        }
        "session" => {
            let paired = state == "paired";
            let state = if state == "pending" && !window {
                "expired"
            } else if state.is_empty() {
                "unknown"
            } else {
                &state
            };
            json!({"state":state,"connected":paired,"approvals":paired&&approvals,
              "handoff":if paired {handoff}else{None},"relay":if paired&&away {relay}else{None},"away":paired&&away})
        }
        _ => {
            if state != "paired" || (!approvals && action == "approval") {
                return Err(deny());
            }
            phone::paired(&tx, peer, action, obj)?
        }
    };
    tx.commit()?;
    Ok(response)
}

async fn client(app: App, endpoint: Endpoint, conn: Connection, local: bool) -> Result<()> {
    let peer = machines::digest(&format!("nearby:{}", conn.remote_id()));
    let code = link::comparison(&conn)?;
    loop {
        let (mut tx, mut rx) = timeout(Duration::from_secs(45), conn.accept_bi()).await??;
        let data = timeout(Duration::from_secs(12), rx.read_to_end(link::REQUEST_LIMIT)).await??;
        let req: Value = serde_json::from_slice(&data)?;
        let relay = endpoint.addr().relay_urls().next().map(|s| s.to_string());
        let frame = match request(&app, &peer, &code, &req, local, relay.as_deref()) {
            Ok(v) => json!({"ok":true,"value":v}),
            Err(e) => {
                json!({"ok":false,"status":e.status.as_u16(),"error":if e.status.is_server_error(){"The Mac could not complete the request."}else{e.body["error"].as_str().unwrap_or("Please retry.")}})
            }
        };
        let body = serde_json::to_vec(&frame)?;
        ensure!(body.len() <= link::RESPONSE_LIMIT);
        timeout(Duration::from_secs(10), tx.write_all(&body)).await??;
        tx.finish()?;
    }
}

async fn serve(app: &App, relay: bool) -> Result<()> {
    let seed = {
        let _db = app.lock();
        profiles::link_seed(&app.root)?
    };
    let endpoint = link::bind(&seed, true, relay).await?;
    let port = endpoint
        .bound_sockets()
        .iter()
        .find(|a| a.is_ipv4())
        .map(|a| a.port())
        .ok_or_else(|| anyhow::anyhow!("No IPv4 connection."))?;
    let id = endpoint.id().to_string();
    let service = format!("Open Harness Mac {}", &id[..5]);
    let mut ad = tokio::process::Command::new("/usr/bin/dns-sd")
        .args([
            "-R",
            &service,
            "_ohchat._udp",
            "local.",
            &port.to_string(),
            &format!("key={id}"),
        ])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    app.lock().execute(
        "UPDATE nearby_settings SET service=?,problem=NULL",
        [service],
    )?;
    // A sleeping Mac cannot receive an incoming relay request. This AC-only
    // assertion belongs to the service lifetime, never the screen or lock.
    #[cfg(target_os = "macos")]
    let _awake = if relay {
        tokio::process::Command::new("/usr/bin/caffeinate")
            .args(["-s", "-w", &std::process::id().to_string()])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
    } else {
        None
    };
    let slots = Arc::new(Semaphore::new(20));
    let mut check = tokio::time::interval(Duration::from_secs(1));
    let mut shutdown = app.shutdown.subscribe();
    let mut clients = tokio::task::JoinSet::new();
    let mut idle = 0;
    loop {
        tokio::select! {
            _=shutdown.wait_for(|v|*v)=>break,
            _=check.tick()=>{
                // Let a connected phone receive the terminal state. Access checks already reject every mutation.
                match active(app) {
                    None if !clients.is_empty() && idle < 6 => idle+=1,
                    Some(mode) if mode==relay => idle=0,
                    _=> break
                }
                ensure!(ad.try_wait()?.is_none(),"Discovery stopped");
            }
            Some(_)=clients.join_next(),if !clients.is_empty()=>{}
            incoming=endpoint.accept()=>{
                let Some(incoming)=incoming else{break};
                let local=matches!(incoming.remote_addr(),IncomingAddr::Ip(addr) if link::private(addr));
                if !local&&!relay{incoming.ignore();continue;}
                let Ok(slot)=slots.clone().try_acquire_owned() else{incoming.ignore();continue};
                let app=app.clone();
                let endpoint=endpoint.clone();
                clients.spawn(async move{
                    let _slot=slot;
                    if let Ok(Ok(conn))=timeout(Duration::from_secs(8),async{incoming.await}).await{
                        let _=client(app,endpoint,conn,local).await;
                    }
                });
            }
        }
    }
    clients.abort_all();
    let _ = ad.kill().await;
    endpoint.close().await;
    Ok(())
}

pub async fn supervise(app: App) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let mut stop = app.shutdown.subscribe();
    let clear = || {
        let _ = app.lock().execute(
            "UPDATE nearby_settings SET service=NULL WHERE service IS NOT NULL",
            [],
        );
    };
    clear();
    while !*stop.borrow() {
        if let Some(relay) = active(&app) {
            if serve(&app, relay).await.is_err() {
                let _=app.lock().execute("UPDATE nearby_settings SET service=NULL,problem='Nearby discovery is unavailable. Check Local Network access and Wi-Fi. Retrying…'",[]);
                sleep(Duration::from_secs(4)).await;
            } else {
                clear();
            }
        }
        tokio::select! { _=sleep(Duration::from_millis(700))=>{}, _=stop.wait_for(|v|*v)=>break }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[test]
    fn grant_requires_local_window_confirmation_and_separate_approval_access() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        let app = App {
            db: Arc::new(Mutex::new(db)),
            root: Arc::new(std::env::temp_dir()),
            token: Arc::new("t".into()),
            local_url: Arc::new("http://127.0.0.1:1".into()),
            shutdown: tokio::sync::watch::channel(false).0,
        };
        let id = machines::digest("phone");
        let call = |action, local| {
            request(
                &app,
                &id,
                "1234 5678",
                &json!({"action":action}),
                local,
                None,
            )
        };
        assert!(call("nearbyPair", true).is_err());
        configure(&app, "begin", "", "").unwrap();
        assert!(call("nearbyPair", false).is_err());
        assert_eq!(call("nearbyPair", true).unwrap()["state"], "pending");
        assert!(call("runs", true).is_err());
        assert!(
            request(
                &app,
                &machines::digest("other"),
                "4321 6789",
                &json!({"action":"nearbyPair"}),
                true,
                None
            )
            .is_err()
        );
        assert!(phone::confirm(&app, &id, "mismatch").is_err());
        assert!(call("runs", true).is_err());
        assert!(call("cancelPairing", true).is_ok());
        assert!(phone::confirm(&app, &id, "1234 5678").is_err());
        assert_eq!(call("nearbyPair", true).unwrap()["state"], "pending");
        app.lock()
            .execute("UPDATE nearby_settings SET expires=0", [])
            .unwrap();
        assert_eq!(call("session", true).unwrap()["state"], "expired");
        assert!(phone::confirm(&app, &id, "1234 5678").is_err());
        configure(&app, "begin", "", "").unwrap();
        call("nearbyPair", true).unwrap();
        phone::confirm(&app, &id, "1234 5678").unwrap();
        assert!(call("cancelPairing", true).is_err());
        assert_eq!(call("session", true).unwrap()["approvals"], false);
        assert!(call("runs", true).is_ok());
        assert_eq!(
            call("approval", true).unwrap_err().status,
            StatusCode::FORBIDDEN
        );
        assert!(call("runs", false).is_err());
        configure(&app, "away", "", "").unwrap();
        assert!(call("runs", false).is_ok());
        assert_eq!(call("session", false).unwrap()["away"], true);
        assert_eq!(call("session", false).unwrap()["approvals"], false);
        assert_eq!(
            call("approval", false).unwrap_err().status,
            StatusCode::FORBIDDEN
        );
        let other = machines::digest("unpaired");
        let remote = |action| {
            request(
                &app,
                &other,
                "1234 5678",
                &json!({"action":action}),
                false,
                Some("https://relay.invalid/"),
            )
        };
        assert!(remote("runs").is_err());
        assert!(remote("session").unwrap()["relay"].is_null());
        configure(&app, "begin", "", "").unwrap();
        assert!(remote("nearbyPair").is_err());
        configure(&app, "local", "", "").unwrap();
        assert!(call("runs", false).is_err());
        assert!(call("runs", true).is_ok());
        configure(&app, "allow", "", &id).unwrap();
        assert_eq!(call("session", true).unwrap()["approvals"], true);
        configure(&app, "restrict", "", &id).unwrap();
        assert_eq!(call("session", true).unwrap()["approvals"], false);
        phone::set_enabled(&app, true).unwrap();
        assert!(phone::dispatch(&app, &id, &json!({"action":"runs"})).is_err());
        configure(&app, "stop", "", "").unwrap();
        assert!(call("runs", true).is_err());
        configure(&app, "resume", "", "").unwrap();
        phone::revoke(&app, &id).unwrap();
        assert!(call("runs", true).is_err());
        assert!(active(&app).is_none());
    }
}
