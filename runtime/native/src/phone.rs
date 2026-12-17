//! Remote phone access: desktop-controlled pairing, grants, and the paired-phone request surface.
//!
//! The private HTTPS listener hashes the phone credential and hands this module a
//! lowercase 64-hex `peer` plus a flat JSON request. The operator HTTP server has no route for it. Every
//! request re-reads the grant inside the same database lock that performs its reads or writes.
use crate::{ApiError, App, machines, now, rows, runs};
use axum::http::StatusCode;
use chrono::{Duration, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

pub const INVITE_SECS: i64 = 300;
const PENDING_SECS: i64 = 900;
const MAX_PENDING: i64 = 5;
const MAX_PHONES: i64 = 16;
/// Serialized-byte budgets (JSON escaping included). The transport limit is 4 MiB per reply.
const LIST_FIELD: usize = 8 * 1024; // per run string in the 100-row run list
const DETAIL_FIELD: usize = 64 * 1024; // per run string in an events reply
const EVENT_FIELD: usize = 128 * 1024; // per payload field; at most 8 fields => ~1 MiB
const EVENT_PAGE: usize = 2 * 1024 * 1024; // conservative budget for the events array
const EVENT_ROWS: usize = 500;
const AGENT_ROWS: usize = 500;
const MACHINE_ROWS: usize = 200;
/// Event types a phone may read; everything else (profile snapshots, tool config, provider
/// auth, secret/sudo prompts, handoffs) never leaves the desktop.
const VISIBLE_EVENTS: &str = "'run.queued','run.started','run.completed','run.failed','run.interrupted','run.cancelled','message.delta','message.complete','approval.request','approval.resolved','run.steered','control.failed','stop.pending','clarify.request'";

fn stamp(seconds: i64) -> String {
    (Utc::now() + Duration::seconds(seconds)).to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn forbidden(message: &str) -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, message)
}
pub fn valid_peer(peer: &str) -> bool {
    peer.len() == 64 && peer.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn valid_ident(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn setting(db: &Connection) -> rusqlite::Result<bool> {
    Ok(db
        .query_row("SELECT enabled FROM phone_settings WHERE id=1", [], |r| {
            r.get::<_, bool>(0)
        })
        .optional()?
        .unwrap_or(false))
}

/// Remote access is off unless the desktop operator turned it on.
#[cfg(test)]
pub fn enabled(app: &App) -> bool {
    setting(&app.lock()).unwrap_or(false)
}

fn purge(db: &Connection) -> rusqlite::Result<()> {
    db.execute("DELETE FROM phone_peers WHERE state='pending' AND peer IN (SELECT peer FROM phone_access WHERE nearby=1) AND NOT EXISTS(SELECT 1 FROM nearby_settings WHERE enabled AND expires>unixepoch())", [])?;
    db.execute(
        "DELETE FROM phone_invitations WHERE expires_at<=?",
        [stamp(0)],
    )?;
    db.execute(
        "DELETE FROM phone_peers WHERE state='pending' AND created_at<=?",
        [stamp(-PENDING_SECS)],
    )?;
    // Idempotency receipts are intentionally kept forever: a retry must never act twice.
    Ok(())
}

/// Current trust state; a stale pending request counts as unknown.
fn peer_state(db: &Connection, peer: &str) -> rusqlite::Result<Option<(String, Option<String>)>> {
    let row: Option<(String, Option<String>, String)> = db
        .query_row(
            "SELECT state,invite_digest,created_at FROM phone_peers WHERE peer=?",
            [peer],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(row.and_then(|(state, digest, created)| {
        if state == "pending" && created <= stamp(-PENDING_SECS) {
            None
        } else {
            Some((state, digest))
        }
    }))
}

// ---- Desktop administration (called only from the authenticated dashboard) ----

pub fn set_enabled(app: &App, on: bool) -> Result<(), ApiError> {
    {
        let db = app.lock();
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO phone_settings(id,enabled,updated_at) VALUES(1,?1,?2) ON CONFLICT(id) DO UPDATE SET enabled=?1,updated_at=?2",
            params![on, now()],
        )?;
        if !on {
            tx.execute("DELETE FROM phone_invitations", [])?;
            tx.execute("DELETE FROM phone_peers WHERE state='pending' AND peer NOT IN (SELECT peer FROM phone_access WHERE nearby=1)", [])?;
        }
        tx.commit()?;
    }
    Ok(())
}

/// Issues a one-use invitation valid for five minutes. Only its digest is stored, and any
/// earlier outstanding invitation is replaced. Returns (secret, expiresAt).
pub fn issue_invitation(app: &App) -> Result<(String, String), ApiError> {
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    purge(&tx)?;
    if !setting(&tx)? {
        return Err(ApiError::conflict("Turn on remote access first."));
    }
    let secret = machines::random()?;
    let expires = stamp(INVITE_SECS);
    tx.execute("DELETE FROM phone_invitations", [])?;
    tx.execute(
        "INSERT INTO phone_invitations(digest,expires_at,created_at) VALUES(?,?,?)",
        params![machines::digest(&secret), expires, now()],
    )?;
    tx.commit()?;
    Ok((secret, expires))
}

/// Settings and phones for the dashboard.
pub fn overview(app: &App) -> Result<Value, ApiError> {
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    purge(&tx)?;
    let phones = rows(
        &tx,
        "SELECT p.peer,p.name,p.state,p.created_at AS createdAt,p.confirmed_at AS confirmedAt,p.revoked_at AS revokedAt, IFNULL(a.nearby,0) AS nearby,IFNULL(a.approvals,1) AS approvals,a.comparison FROM phone_peers p LEFT JOIN phone_access a USING(peer) ORDER BY p.created_at DESC",
        &[],
    )?;
    let invitation: bool =
        tx.query_row("SELECT EXISTS(SELECT 1 FROM phone_invitations)", [], |r| {
            r.get(0)
        })?;
    let enabled = setting(&tx)?;
    tx.commit()?;
    Ok(json!({"enabled":enabled,"invitation":invitation,"phones":phones}))
}

/// The local operator confirms the pending phone whose fingerprint matches the one it shows.
pub fn confirm(app: &App, peer: &str, comparison: &str) -> Result<(), ApiError> {
    if !valid_peer(peer) {
        return Err(ApiError::bad("Invalid phone fingerprint."));
    }
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    purge(&tx)?;
    let local = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM phone_access WHERE peer=? AND nearby=1)",
        [peer],
        |r| r.get::<_, bool>(0),
    )?;
    if local {
        if tx.execute(
            "UPDATE nearby_settings SET expires=0 WHERE enabled AND expires>unixepoch()",
            [],
        )? != 1
        {
            return Err(ApiError::conflict(
                "Pairing expired. Choose Add iPhone to try again.",
            ));
        }
        if tx.execute(
            "UPDATE phone_access SET comparison=NULL WHERE peer=? AND comparison=? AND nearby",
            [peer, comparison],
        )? != 1
        {
            return Err(ApiError::conflict(
                "The pairing number changed. Compare both screens again.",
            ));
        }
    } else if !setting(&tx)? {
        return Err(ApiError::conflict("Remote access is off."));
    }
    let stamp = now();
    if tx.execute(
        "UPDATE phone_peers SET state='paired',confirmed_at=?1,updated_at=?1 WHERE peer=?2 AND state='pending'",
        params![stamp, peer],
    )? != 1
    {
        return Err(ApiError::conflict("That phone is not waiting for confirmation."));
    }
    tx.commit()?;
    Ok(())
}

/// Revokes (or rejects) a phone and closes its live connection.
pub fn revoke(app: &App, peer: &str) -> Result<(), ApiError> {
    if !valid_peer(peer) {
        return Err(ApiError::bad("Invalid phone fingerprint."));
    }
    {
        let db = app.lock();
        let tx = db.unchecked_transaction()?;
        let stamp = now();
        if tx.execute(
            "UPDATE phone_peers SET state='revoked',revoked_at=?1,updated_at=?1 WHERE peer=?2 AND state IN ('pending','paired')",
            params![stamp, peer],
        )? != 1
        {
            return Err(ApiError::missing("That phone is not paired."));
        }
        if tx.execute(
            "UPDATE phone_access SET comparison=NULL WHERE peer=? AND comparison IS NOT NULL",
            [peer],
        )? > 0
        {
            tx.execute("UPDATE nearby_settings SET expires=0", [])?;
        }
        tx.commit()?;
    }
    Ok(())
}

// ---- Authenticated phone requests ----

#[allow(dead_code)] // Called by the phone host transport.
pub fn dispatch(app: &App, peer: &str, req: &Value) -> Result<Value, ApiError> {
    if !valid_peer(peer) {
        return Err(ApiError::bad("Invalid phone identity."));
    }
    let obj = req
        .as_object()
        .ok_or_else(|| ApiError::bad("Request must be a JSON object."))?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("Missing action."))?;
    // One lock covers the grant check and everything the request reads or writes.
    let db = app.lock();
    let tx = db.unchecked_transaction()?;
    if !setting(&tx)? {
        return Err(forbidden("Remote access is turned off on the desktop."));
    }
    let state = peer_state(&tx, peer)?;
    let access = tx
        .query_row(
            "SELECT nearby,approvals FROM phone_access WHERE peer=?",
            [peer],
            |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    if access.is_some_and(|a| a.0) {
        return Err(forbidden("Use the original phone connection."));
    }
    if action == "approval" && access.is_some_and(|a| !a.1) {
        return Err(forbidden("Review this request on the Mac."));
    }
    let out = match action {
        "session" => {
            let name = state.as_ref().map(|s| s.0.as_str()).unwrap_or("unknown");
            let mut reply = json!({"state":name,"connected":name == "paired"});
            if name == "paired" && access.is_some_and(|a| !a.1) {
                reply["approvals"] = false.into()
            }
            reply
        }
        "pair" => pair(&tx, peer, obj, state)?,
        _ => {
            if state.as_ref().map(|s| s.0.as_str()) != Some("paired") {
                return Err(forbidden(
                    "This phone is not paired. Pair it with the desktop first.",
                ));
            }
            paired(&tx, peer, action, obj)?
        }
    };
    tx.commit()?;
    Ok(out)
}

fn pair(
    tx: &Connection,
    peer: &str,
    obj: &Map<String, Value>,
    state: Option<(String, Option<String>)>,
) -> Result<Value, ApiError> {
    let invite = obj
        .get("invite")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| ApiError::bad("An invitation is required."))?;
    let name: String = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("iPhone")
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let name = if name.trim().is_empty() {
        "iPhone".to_owned()
    } else {
        name.trim().to_owned()
    };
    let digest = machines::digest(invite);
    match &state {
        Some((s, _)) if s == "paired" => {
            return Err(ApiError::conflict("This phone is already paired."));
        }
        // A retry after a lost reply carries the same already-consumed invitation.
        Some((s, Some(d))) if s == "pending" => {
            return if machines::secure_eq(d, &digest) {
                Ok(json!({"state":"pending","connected":false}))
            } else {
                Err(ApiError::conflict(
                    "This phone is already waiting for desktop confirmation.",
                ))
            };
        }
        Some((s, None)) if s == "pending" => {
            return Err(ApiError::conflict(
                "This phone is already waiting for desktop confirmation.",
            ));
        }
        _ => {}
    }
    purge(tx)?;
    let pending: i64 = tx.query_row(
        "SELECT count(*) FROM phone_peers WHERE state='pending'",
        [],
        |r| r.get(0),
    )?;
    let phones: i64 = tx.query_row(
        "SELECT count(*) FROM phone_peers WHERE state!='revoked' AND peer!=?",
        [peer],
        |r| r.get(0),
    )?;
    if pending >= MAX_PENDING || phones >= MAX_PHONES {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many phones. Revoke one on the desktop first.",
        ));
    }
    // Atomic consume: a second use, an expired invitation, or a guess all match zero rows.
    if tx.execute(
        "DELETE FROM phone_invitations WHERE digest=? AND expires_at>?",
        params![digest, stamp(0)],
    )? != 1
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "The invitation is invalid or has expired.",
        ));
    }
    let at = now();
    tx.execute(
        "INSERT INTO phone_peers(peer,name,state,invite_digest,created_at,updated_at) VALUES(?1,?2,'pending',?3,?4,?4)
         ON CONFLICT(peer) DO UPDATE SET name=?2,state='pending',invite_digest=?3,created_at=?4,confirmed_at=NULL,revoked_at=NULL,updated_at=?4",
        params![peer, name, digest, at],
    )?;
    Ok(json!({"state":"pending","connected":false}))
}

pub(super) fn paired(
    tx: &Connection,
    peer: &str,
    action: &str,
    obj: &Map<String, Value>,
) -> Result<Value, ApiError> {
    match action {
        "agents" => agents(tx),
        "runs" => run_list(tx),
        "machines" => machine_list(tx),
        "events" => events(tx, obj),
        "create" => {
            let agent = text(obj, "agentId")?;
            let prompt = text(obj, "prompt")?;
            let mut body = json!({"agentId":agent,"prompt":prompt});
            if obj.contains_key("replyToRunId") {
                body["replyToRunId"] = ident(obj, "replyToRunId")?.into();
            }
            once(tx, peer, action, obj, body.clone(), || {
                let run = runs::create(tx, &body)?;
                project_run(tx, &run, LIST_FIELD)
            })
        }
        "steer" => {
            let key = ident(obj, "id")?;
            let body = text(obj, "text")?;
            if body.trim().is_empty() {
                return Err(ApiError::bad("Enter a message."));
            }
            once(tx, peer, action, obj, json!({"id":key,"text":body}), || {
                runs::control_in(tx, &key, "steer", &json!({"text":body}))
            })
        }
        "approval" => {
            let key = ident(obj, "id")?;
            let approval = ident(obj, "approvalId")?;
            let decision = match obj.get("decision").and_then(Value::as_str) {
                Some(d @ ("once" | "deny")) => d.to_owned(),
                _ => return Err(ApiError::bad("Choose Allow once or Deny.")),
            };
            once(
                tx,
                peer,
                action,
                obj,
                json!({"id":key,"approvalId":approval,"decision":decision}),
                || {
                    runs::control_in(
                        tx,
                        &key,
                        "approval",
                        &json!({"approvalId":approval,"decision":decision}),
                    )
                },
            )
        }
        _ => Err(ApiError::bad("Unsupported action.")),
    }
}

fn text(obj: &Map<String, Value>, key: &str) -> Result<String, ApiError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 1_000_000)
        .map(str::to_owned)
        .ok_or_else(|| ApiError::bad(format!("Missing or invalid {key}.")))
}
fn ident(obj: &Map<String, Value>, key: &str) -> Result<String, ApiError> {
    let value = text(obj, key)?;
    if valid_ident(&value) {
        Ok(value)
    } else {
        Err(ApiError::bad(format!("Invalid {key}.")))
    }
}

/// Replay receipts keyed by (peer, requestId). The first operation and body are immutable:
/// an identical retry returns the stored reply without acting again, anything else conflicts.
/// The receipt commits in the same transaction as the effect.
fn once(
    tx: &Connection,
    peer: &str,
    operation: &str,
    obj: &Map<String, Value>,
    body: Value,
    run: impl FnOnce() -> Result<Value, ApiError>,
) -> Result<Value, ApiError> {
    let request = obj
        .get("requestId")
        .and_then(Value::as_str)
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
        .ok_or_else(|| ApiError::bad("requestId must be a UUID."))?
        .hyphenated()
        .to_string();
    let digest = machines::digest(&body.to_string());
    let seen: Option<(String, String, String)> = tx
        .query_row(
            "SELECT operation,body_digest,response_json FROM phone_receipts WHERE peer=? AND request_id=?",
            params![peer, request],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((op, old, reply)) = seen {
        return if op == operation && machines::secure_eq(&old, &digest) {
            Ok(serde_json::from_str(&reply)?)
        } else {
            Err(ApiError::conflict(
                "That requestId was already used for a different request.",
            ))
        };
    }
    let reply = run()?;
    tx.execute(
        "INSERT INTO phone_receipts(peer,request_id,operation,body_digest,response_json,created_at) VALUES(?,?,?,?,?,?)",
        params![peer, request, operation, digest, reply.to_string(), now()],
    )?;
    Ok(reply)
}

/// Serialized JSON size of one char inside a string literal.
fn cost(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}
/// UTF-8-safe preview whose serialized form fits `budget` bytes; truncation ends in a
/// visible ellipsis. Control characters (including NUL) are preserved, not stripped.
fn preview(s: &str, budget: usize) -> String {
    let mut total = 0;
    for c in s.chars() {
        total += cost(c);
        if total > budget {
            let mut out = String::new();
            let mut used = '…'.len_utf8();
            for c in s.chars() {
                used += cost(c);
                if used > budget {
                    break;
                }
                out.push(c);
            }
            out.push('…');
            return out;
        }
    }
    s.to_owned()
}
fn clip(s: &str) -> Value {
    json!(preview(s, EVENT_FIELD))
}

fn agents(db: &Connection) -> Result<Value, ApiError> {
    let mut statement = db.prepare("SELECT json FROM agent_profiles ORDER BY rowid LIMIT ?")?;
    let raw = statement
        .query_map([AGENT_ROWS as i64], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut agents = vec![];
    for json in raw {
        let Ok(profile) = serde_json::from_str::<Value>(&json) else {
            continue;
        };
        let Some(id) = profile["id"].as_str() else {
            continue;
        };
        let machine = profile["computer"]["machineId"].as_str().unwrap_or("local");
        agents.push(json!({
            "id":preview(id, 256),
            "name":preview(profile["name"].as_str().unwrap_or(id), 256),
            "role":preview(profile["role"].as_str().unwrap_or(""), 512),
            "machineId":preview(machines::public(machine), 256),
            "profile":{"harness":preview(profile["harness"].as_str().unwrap_or("hermes"), 64)}
        }));
    }
    Ok(json!({"agents":agents}))
}

fn machine_list(db: &Connection) -> Result<Value, ApiError> {
    let mut list = vec![];
    for rec in rows(
        db,
        "SELECT id FROM machines WHERE id!='local' AND revoked_at IS NULL ORDER BY local DESC,name LIMIT ?",
        &[&(MACHINE_ROWS as i64)],
    )? {
        let m = machines::info(db, rec["id"].as_str().unwrap_or_default())?;
        let id = machines::public(m["id"].as_str().unwrap_or_default());
        list.push(json!({
            "id":preview(id, 256),
            "name":m["name"].as_str().map(|s| preview(s, 256)),
            "status":m["status"],
            "lastSeenAt":m["lastSeenAt"]
        }));
    }
    Ok(json!({"machines":list}))
}

/// Human-facing run fields only. Capabilities come from the saved run harness and worker
/// binding, never from the agent's current assignment. String fields are previews that fit
/// `field` serialized bytes each.
fn project_run(db: &Connection, run: &Value, field: usize) -> Result<Value, ApiError> {
    let key = run["id"].as_str().unwrap_or_default();
    let cut = |v: &Value, limit: usize| match v.as_str() {
        Some(s) => json!(preview(s, limit)),
        None => v.clone(),
    };
    let machine = match run["machine_id"].as_str() {
        Some(m) => json!(machines::public(m)),
        None => Value::Null,
    };
    let can_steer = runs::control_target(db, key)?.is_some_and(|t| t.3 == "hermes");
    let can_decide = can_steer
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM approvals WHERE run_id=? AND state='pending')",
            [key],
            |r| r.get::<_, bool>(0),
        )?;
    Ok(json!({
        "id":cut(&run["id"], 256),"conversation_id":cut(&run["conversation_id"],256),"agent_id":cut(&run["agent_id"], 256),
        "prompt":cut(&run["prompt"], field),"state":run["state"],
        "result":cut(&run["result"], field),"error":cut(&run["error"], field),
        "created_at":run["created_at"],"updated_at":run["updated_at"],
        "machine_id":machine,"machine_connection":run["machine_connection"],
        "canSteer":can_steer,"canDecide":can_decide
    }))
}

fn run_list(db: &Connection) -> Result<Value, ApiError> {
    let mut list = vec![];
    for r in rows(
        db,
        "SELECT id FROM runs ORDER BY created_at DESC,rowid DESC LIMIT 100",
        &[],
    )? {
        let run = runs::get_run(db, r["id"].as_str().unwrap_or_default())?;
        list.push(project_run(db, &run, LIST_FIELD)?);
    }
    Ok(json!({"runs":list}))
}

fn pick(payload: &Value, keys: &[&str]) -> Value {
    let mut out = Map::new();
    for key in keys {
        if let Some(s) = payload[*key].as_str() {
            out.insert((*key).to_owned(), clip(s));
        }
    }
    Value::Object(out)
}
fn human_payload(kind: &str, payload: &Value) -> Value {
    match kind {
        "run.queued" => json!({"position":payload["position"].as_i64()}),
        "message.delta" | "message.complete" => pick(payload, &["text"]),
        "run.completed" | "run.failed" | "run.interrupted" | "run.cancelled" => {
            pick(payload, &["result", "error"])
        }
        "approval.request" => pick(
            payload,
            &[
                "approvalId",
                "command",
                "description",
                "title",
                "tool",
                "reason",
                "message",
                "summary",
            ],
        ),
        "approval.resolved" => pick(payload, &["approvalId", "decision"]),
        "run.steered" => pick(payload, &["text", "error"]),
        "control.failed" => pick(payload, &["approvalId", "text", "error"]),
        "clarify.request" => pick(payload, &["question", "prompt", "message"]),
        _ => json!({}),
    }
}

fn events(db: &Connection, obj: &Map<String, Value>) -> Result<Value, ApiError> {
    let key = ident(obj, "id")?;
    let after = match obj.get("after") {
        None | Some(Value::Null) => 0,
        Some(v) => v
            .as_i64()
            .filter(|n| *n >= 0)
            .ok_or_else(|| ApiError::bad("Invalid event cursor."))?,
    };
    let run = runs::get_run(db, &key).map_err(|_| ApiError::missing("Run not found."))?;
    let mut statement = db.prepare(&format!("SELECT seq,id,run_id,type,payload_json,created_at FROM events WHERE run_id=? AND seq>? AND type IN ({VISIBLE_EVENTS}) ORDER BY seq LIMIT {}", EVENT_ROWS + 1))?;
    let mut cursor = statement.query(params![key, after])?;
    // Stream rows: only one raw payload is alive at a time. Stop before the projected page
    // would exceed its budget; the client resumes after the last emitted seq.
    let mut list = vec![];
    let mut used = 0;
    let mut more = false;
    while let Some(row) = cursor.next()? {
        let raw: String = row.get(4)?;
        let payload: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        drop(raw);
        let kind: String = row.get(3)?;
        let event = json!({
            "seq":row.get::<_, i64>(0)?,"id":row.get::<_, String>(1)?,
            "runId":row.get::<_, String>(2)?,"type":&kind,
            "payload":human_payload(&kind, &payload),
            "createdAt":row.get::<_, String>(5)?
        });
        let size = event.to_string().len() + 1;
        if list.len() >= EVENT_ROWS || (!list.is_empty() && used + size > EVENT_PAGE) {
            more = true;
            break;
        }
        used += size;
        list.push(event);
    }
    let mut turns = crate::rows(
        db,
        "SELECT id, substr(prompt,1,1000) AS prompt, substr(result,1,1000) AS result, state FROM runs WHERE agent_id=? AND conversation_id=? ORDER BY rowid DESC LIMIT 32",
        &[&run["agent_id"].as_str(), &run["conversation_id"].as_str()],
    )?;
    turns.reverse();
    Ok(
        json!({"turns":turns,"run":project_run(db, &run, DETAIL_FIELD)?,"events":list,"hasMore":more}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const R1: &str = "11111111-1111-4111-8111-111111111111";
    const R2: &str = "22222222-2222-4222-8222-222222222222";

    fn app() -> App {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        crate::profiles::init(&db).unwrap();
        db.execute(
            "INSERT INTO agent_profiles VALUES('worker',1,?)",
            [r#"{"id":"worker","name":"Worker","role":"Dev","harness":"hermes","secretRef":"HIDDEN"}"#],
        )
        .unwrap();
        App {
            db: Arc::new(Mutex::new(db)),
            root: Arc::new(std::env::temp_dir()),
            token: Arc::new("token".into()),
            local_url: Arc::new("http://127.0.0.1:4317".into()),
            shutdown: tokio::sync::watch::channel(false).0,
        }
    }
    fn call(app: &App, peer: &str, req: Value) -> Result<Value, ApiError> {
        dispatch(app, peer, &req)
    }
    fn status(r: Result<Value, ApiError>) -> StatusCode {
        r.unwrap_err().status
    }
    /// Pair and confirm `peer`.
    fn trust(app: &App, peer: &str) {
        let (invite, _) = issue_invitation(app).unwrap();
        call(
            app,
            peer,
            json!({"action":"pair","invite":invite,"name":"Test phone"}),
        )
        .unwrap();
        confirm(app, peer, "").unwrap();
    }
    fn running_run(app: &App, id: &str, harness: &str) {
        let db = app.lock();
        db.execute("INSERT INTO runs(id,agent_id,conversation_id,prompt,state,created_at,updated_at) VALUES(?,'worker','c','hi','running','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')", [id]).unwrap();
        db.execute(
            "INSERT INTO native_run_bindings(run_id,command_id,machine_id) VALUES(?,?,'machine-local')",
            params![id, format!("cmd-{id}")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO run_profiles VALUES(?,'worker',1,?)",
            params![id, json!({"harness":harness}).to_string()],
        )
        .unwrap();
    }
    fn commands(app: &App, kind: &str) -> i64 {
        app.lock()
            .query_row(
                "SELECT count(*) FROM runner_commands WHERE kind=?",
                [kind],
                |r| r.get(0),
            )
            .unwrap()
    }

    #[test]
    fn remote_access_is_off_by_default_and_blocks_everything() {
        let app = app();
        assert!(!enabled(&app));
        assert_eq!(
            status(call(&app, A, json!({"action":"session"}))),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            issue_invitation(&app).unwrap_err().status,
            StatusCode::CONFLICT
        );
    }

    #[test]
    fn invitation_is_one_use_expires_and_stores_only_a_digest() {
        let app = app();
        set_enabled(&app, true).unwrap();
        let (invite, _) = issue_invitation(&app).unwrap();
        let stored: String = app
            .lock()
            .query_row("SELECT digest FROM phone_invitations", [], |r| r.get(0))
            .unwrap();
        assert_ne!(stored, invite);
        assert_eq!(stored, machines::digest(&invite));
        assert_eq!(
            status(call(&app, A, json!({"action":"pair","invite":"nope"}))),
            StatusCode::FORBIDDEN
        );
        let pending = call(
            &app,
            A,
            json!({"action":"pair","invite":invite,"name":"Pat"}),
        )
        .unwrap();
        assert_eq!(pending, json!({"state":"pending","connected":false}));
        // A lost reply may be retried by the same phone; nobody else can reuse the secret.
        assert_eq!(
            call(&app, A, json!({"action":"pair","invite":invite})).unwrap()["state"],
            "pending"
        );
        assert_eq!(
            status(call(&app, B, json!({"action":"pair","invite":invite}))),
            StatusCode::FORBIDDEN
        );
        let (late, _) = issue_invitation(&app).unwrap();
        app.lock()
            .execute(
                "UPDATE phone_invitations SET expires_at='2000-01-01T00:00:00.000Z'",
                [],
            )
            .unwrap();
        assert_eq!(
            status(call(&app, B, json!({"action":"pair","invite":late}))),
            StatusCode::FORBIDDEN
        );
        // A newer invitation replaces an outstanding one.
        let (first, _) = issue_invitation(&app).unwrap();
        let (second, _) = issue_invitation(&app).unwrap();
        assert_eq!(
            status(call(&app, B, json!({"action":"pair","invite":first}))),
            StatusCode::FORBIDDEN
        );
        call(&app, B, json!({"action":"pair","invite":second})).unwrap();
    }

    #[test]
    fn capacity_keeps_invitation_available_for_retry() {
        let app = app();
        set_enabled(&app, true).unwrap();
        let first = format!("{:064x}", 0);
        for index in 0..MAX_PENDING {
            let peer = format!("{index:064x}");
            let (invite, _) = issue_invitation(&app).unwrap();
            call(&app, &peer, json!({"action":"pair","invite":invite})).unwrap();
        }
        let (invite, _) = issue_invitation(&app).unwrap();
        let request = json!({"action":"pair","invite":invite});
        assert_eq!(
            status(call(&app, A, request.clone())),
            StatusCode::TOO_MANY_REQUESTS
        );
        revoke(&app, &first).unwrap();
        assert_eq!(call(&app, A, request).unwrap()["state"], "pending");
    }

    #[test]
    fn pending_phone_cannot_act_until_the_desktop_confirms() {
        let app = app();
        set_enabled(&app, true).unwrap();
        let (invite, _) = issue_invitation(&app).unwrap();
        call(&app, A, json!({"action":"pair","invite":invite})).unwrap();
        assert_eq!(
            call(&app, A, json!({"action":"session"})).unwrap(),
            json!({"state":"pending","connected":false})
        );
        assert_eq!(
            status(call(&app, A, json!({"action":"agents"}))),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            confirm(&app, "nothex", "").unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
        confirm(&app, A, "").unwrap();
        assert_eq!(
            call(&app, A, json!({"action":"session"})).unwrap(),
            json!({"state":"paired","connected":true})
        );
        assert_eq!(
            call(&app, A, json!({"action":"agents"})).unwrap()["agents"],
            json!([{"id":"worker","name":"Worker","role":"Dev","machineId":"local","profile":{"harness":"hermes"}}])
        );
        // Unknown phones can only ask about themselves or pair.
        assert_eq!(
            call(&app, B, json!({"action":"session"})).unwrap()["state"],
            "unknown"
        );
        assert_eq!(
            status(call(&app, B, json!({"action":"runs"}))),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn revocation_and_disable_take_effect_on_the_next_request() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        call(&app, A, json!({"action":"runs"})).unwrap();
        revoke(&app, A).unwrap();
        assert_eq!(
            status(call(&app, A, json!({"action":"runs"}))),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(&app, A, json!({"action":"session"})).unwrap(),
            json!({"state":"revoked","connected":false})
        );
        assert_eq!(revoke(&app, A).unwrap_err().status, StatusCode::NOT_FOUND);

        // Disable drops invitations and pending requests, and blocks paired phones.
        trust(&app, B);
        let (invite, _) = issue_invitation(&app).unwrap();
        let c = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
        call(&app, c, json!({"action":"pair","invite":invite})).unwrap();
        let (outstanding, _) = issue_invitation(&app).unwrap();
        set_enabled(&app, false).unwrap();
        assert_eq!(
            status(call(&app, B, json!({"action":"runs"}))),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(call(&app, c, json!({"action":"session"}))),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            confirm(&app, c, "").unwrap_err().status,
            StatusCode::CONFLICT
        );
        assert_eq!(
            status(call(&app, A, json!({"action":"pair","invite":outstanding}))),
            StatusCode::FORBIDDEN
        );
        set_enabled(&app, true).unwrap();
        assert_eq!(
            call(&app, c, json!({"action":"session"})).unwrap()["state"],
            "unknown"
        );
        assert_eq!(
            status(call(&app, A, json!({"action":"pair","invite":outstanding}))),
            StatusCode::FORBIDDEN
        );
        call(&app, B, json!({"action":"runs"})).unwrap();
        // A confirmed phone cannot be re-confirmed; a stale request cannot be confirmed.
        assert_eq!(
            confirm(&app, B, "").unwrap_err().status,
            StatusCode::CONFLICT
        );
    }

    #[test]
    fn run_and_event_views_expose_only_human_facing_fields() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        running_run(&app, "run-1", "hermes");
        {
            let db = app.lock();
            runs::record(
                &db,
                "run-1",
                "profile.applied",
                &json!({"allowedTools":["x"],"computer":{}}),
            )
            .unwrap();
            runs::record(&db, "run-1", "secret.request", &json!({"prompt":"token"})).unwrap();
            runs::record(
                &db,
                "run-1",
                "message.delta",
                &json!({"text":"hello","raw":"drop","session_id":"s"}),
            )
            .unwrap();
            runs::record(
                &db,
                "run-1",
                "approval.request",
                &json!({"approvalId":"ap1","command":"ls","request_id":"gw","env":{"K":"V"}}),
            )
            .unwrap();
            db.execute("INSERT INTO approvals(id,run_id,gateway_request_id,payload_json,state,created_at) VALUES('ap1','run-1','gw','{}','pending','now')", []).unwrap();
        }
        let view = call(&app, A, json!({"action":"events","id":"run-1","after":0})).unwrap();
        let kinds: Vec<&str> = view["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["type"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["message.delta", "approval.request"]);
        assert_eq!(view["events"][0]["payload"], json!({"text":"hello"}));
        assert_eq!(
            view["events"][1]["payload"],
            json!({"approvalId":"ap1","command":"ls"})
        );
        let run = view["run"].as_object().unwrap();
        let mut keys: Vec<_> = run.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "agent_id",
                "canDecide",
                "canSteer",
                "conversation_id",
                "created_at",
                "error",
                "id",
                "machine_connection",
                "machine_id",
                "prompt",
                "result",
                "state",
                "updated_at"
            ]
        );
        assert_eq!(run["canSteer"], true);
        assert_eq!(run["canDecide"], true);
        let seq = view["events"][0]["seq"].as_i64().unwrap();
        let next = call(&app, A, json!({"action":"events","id":"run-1","after":seq})).unwrap();
        assert_eq!(next["events"].as_array().unwrap().len(), 1);
        for bad in [json!(-1), json!(1.5), json!("1")] {
            assert_eq!(
                status(call(
                    &app,
                    A,
                    json!({"action":"events","id":"run-1","after":bad})
                )),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            status(call(&app, A, json!({"action":"events","id":"../x"}))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(call(&app, A, json!({"action":"events","id":"missing"}))),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status(call(&app, A, json!({"action":"admin"}))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(dispatch(&app, A, &json!(["agents"]))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(dispatch(&app, "ABC", &json!({"action":"agents"}))),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn capabilities_follow_the_saved_run_not_the_current_agent() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        running_run(&app, "other", "codex");
        running_run(&app, "native", "hermes");
        app.lock()
            .execute(
                "UPDATE native_run_bindings SET stopping=1 WHERE run_id='native'",
                [],
            )
            .unwrap();
        let runs = call(&app, A, json!({"action":"runs"})).unwrap();
        for run in runs["runs"].as_array().unwrap() {
            assert_eq!(run["canSteer"], false, "{run}");
            assert_eq!(run["canDecide"], false);
        }
        let steer = json!({"action":"steer","id":"other","text":"go","requestId":R1});
        assert_eq!(status(call(&app, A, steer)), StatusCode::CONFLICT);
        assert_eq!(commands(&app, "steer"), 0);
    }

    #[test]
    fn create_is_idempotent_per_peer_and_rejects_conflicting_reuse() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        trust(&app, B);
        let req = json!({"action":"create","agentId":"worker","prompt":"do it","requestId":R1});
        let first = call(&app, A, req.clone()).unwrap();
        assert_eq!(first["state"], "queued");
        assert_eq!(call(&app, A, req).unwrap(), first);
        let count = |app: &App| -> i64 {
            app.lock()
                .query_row("SELECT count(*) FROM runs", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(count(&app), 1);
        let changed = json!({"action":"create","agentId":"worker","prompt":"other","requestId":R1});
        assert_eq!(status(call(&app, A, changed.clone())), StatusCode::CONFLICT);
        let wrong_op = json!({"action":"steer","id":"x","text":"t","requestId":R1});
        assert_eq!(status(call(&app, A, wrong_op)), StatusCode::CONFLICT);
        assert_eq!(count(&app), 1);
        // The same UUID from another phone is an independent request.
        assert_eq!(call(&app, B, changed).unwrap()["prompt"], "other");
        assert_eq!(count(&app), 2);
        for bad in [json!({}), json!({"requestId":"not-a-uuid"})] {
            let mut req = json!({"action":"create","agentId":"worker","prompt":"p"});
            req.as_object_mut()
                .unwrap()
                .extend(bad.as_object().unwrap().clone());
            assert_eq!(status(call(&app, A, req)), StatusCode::BAD_REQUEST);
        }
        let missing = json!({"action":"create","agentId":"nobody","prompt":"p","requestId":R2});
        assert_eq!(status(call(&app, A, missing)), StatusCode::BAD_REQUEST);
        // A failed request leaves no receipt, so it can be corrected under the same id.
        let fixed = json!({"action":"create","agentId":"worker","prompt":"p","requestId":R2});
        call(&app, A, fixed).unwrap();
    }

    #[test]
    fn receipts_never_expire() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        let req = json!({"action":"create","agentId":"worker","prompt":"do it","requestId":R1});
        let first = call(&app, A, req.clone()).unwrap();
        app.lock()
            .execute(
                "UPDATE phone_receipts SET created_at='2000-01-01T00:00:00.000Z'",
                [],
            )
            .unwrap();
        issue_invitation(&app).unwrap();
        overview(&app).unwrap();
        assert_eq!(call(&app, A, req).unwrap(), first);
        let changed = json!({"action":"create","agentId":"worker","prompt":"other","requestId":R1});
        assert_eq!(status(call(&app, A, changed)), StatusCode::CONFLICT);
        let runs: i64 = app
            .lock()
            .query_row("SELECT count(*) FROM runs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs, 1);
    }

    #[test]
    fn machine_ids_are_public_and_agents_report_their_machine() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        running_run(&app, "run-1", "hermes");
        app.lock()
            .execute(
                "INSERT INTO agent_profiles VALUES('remote',1,?)",
                [r#"{"id":"remote","name":"R","harness":"codex","computer":{"machineId":"m-9"}}"#],
            )
            .unwrap();
        let list = call(&app, A, json!({"action":"agents"})).unwrap();
        assert_eq!(list["agents"][0]["machineId"], "local");
        assert_eq!(list["agents"][1]["machineId"], "m-9");
        let runs = call(&app, A, json!({"action":"runs"})).unwrap();
        assert_eq!(runs["runs"][0]["machine_id"], "local");
    }

    #[test]
    fn long_event_pages_are_bounded_resumable_and_readable() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        running_run(&app, "run-1", "hermes");
        let unit = "\0\n\"\\\u{7}é😀\u{202e}\u{7f}x";
        let huge = unit.repeat(20_000);
        {
            let db = app.lock();
            for i in 0..40 {
                let text = format!("{i}:{huge}");
                runs::record(&db, "run-1", "message.delta", &json!({"text":text})).unwrap();
            }
            runs::record(&db, "run-1", "approval.request", &json!({"approvalId":"ap1","command":huge,"description":huge,"title":huge,"tool":huge,"reason":huge,"message":huge,"summary":huge})).unwrap();
            db.execute("UPDATE runs SET prompt=?", [&huge]).unwrap();
        }
        let expected: Vec<i64> = {
            let db = app.lock();
            let mut s = db
                .prepare("SELECT seq FROM events WHERE type IN ('message.delta','approval.request') ORDER BY seq")
                .unwrap();
            s.query_map([], |r| r.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        let (mut after, mut seen, mut pages) = (0, vec![], 0);
        loop {
            let page = call(
                &app,
                A,
                json!({"action":"events","id":"run-1","after":after}),
            )
            .unwrap();
            assert!(page.to_string().len() <= 4 * 1024 * 1024);
            let events = page["events"].as_array().unwrap();
            assert!(!events.is_empty());
            seen.extend(events.iter().map(|e| e["seq"].as_i64().unwrap()));
            after = *seen.last().unwrap();
            pages += 1;
            if events[0]["type"] == "message.delta" {
                let text = events[0]["payload"]["text"].as_str().unwrap();
                assert!(text.contains('\0') && text.ends_with('…'));
            }
            if !page["hasMore"].as_bool().unwrap() {
                break;
            }
        }
        assert!(pages > 1);
        assert_eq!(seen, expected);
        // Run lists stay bounded even when every run has an escape-heavy prompt.
        {
            let db = app.lock();
            for i in 0..120 {
                db.execute("INSERT INTO runs(id,agent_id,conversation_id,prompt,result,error,state,created_at,updated_at) VALUES(?1,'worker','c',?2,?2,?2,'completed','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')", params![format!("r{i}"), "\0".repeat(100_000)]).unwrap();
            }
        }
        let list = call(&app, A, json!({"action":"runs"})).unwrap();
        assert_eq!(list["runs"].as_array().unwrap().len(), 100);
        assert!(list.to_string().len() <= 4 * 1024 * 1024);
    }

    #[test]
    fn steer_and_approval_commit_with_their_receipt() {
        let app = app();
        set_enabled(&app, true).unwrap();
        trust(&app, A);
        running_run(&app, "run-1", "hermes");
        let steer = json!({"action":"steer","id":"run-1","text":"focus","requestId":R1});
        let ack = json!({"ok":true,"pending":true});
        assert_eq!(call(&app, A, steer.clone()).unwrap(), ack);
        assert_eq!(call(&app, A, steer).unwrap(), ack);
        assert_eq!(commands(&app, "steer"), 1);
        let edited = json!({"action":"steer","id":"run-1","text":"changed","requestId":R1});
        assert_eq!(status(call(&app, A, edited)), StatusCode::CONFLICT);
        assert_eq!(
            status(call(
                &app,
                A,
                json!({"action":"steer","id":"run-1","text":"  ","requestId":R2})
            )),
            StatusCode::BAD_REQUEST
        );

        app.lock().execute("INSERT INTO approvals(id,run_id,gateway_request_id,payload_json,state,created_at) VALUES('ap1','run-1','gw','{}','pending','now')", []).unwrap();
        let wide = json!({"action":"approval","id":"run-1","approvalId":"ap1","decision":"always","requestId":R2});
        assert_eq!(status(call(&app, A, wide)), StatusCode::BAD_REQUEST);
        let approve = json!({"action":"approval","id":"run-1","approvalId":"ap1","decision":"once","requestId":R2});
        assert_eq!(call(&app, A, approve.clone()).unwrap(), ack);
        assert_eq!(call(&app, A, approve).unwrap(), ack);
        assert_eq!(commands(&app, "approval"), 1);
        let state: String = app
            .lock()
            .query_row("SELECT state FROM approvals WHERE id='ap1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(state, "resolving");
        // A different request for the already-resolving approval is refused and queues nothing.
        let again = json!({"action":"approval","id":"run-1","approvalId":"ap1","decision":"deny","requestId":"33333333-3333-4333-8333-333333333333"});
        assert_eq!(status(call(&app, A, again)), StatusCode::CONFLICT);
        assert_eq!(commands(&app, "approval"), 1);
        // Revocation stops replays too: the grant is checked before any receipt is read.
        revoke(&app, A).unwrap();
        let replay = json!({"action":"steer","id":"run-1","text":"focus","requestId":R1});
        assert_eq!(status(call(&app, A, replay)), StatusCode::FORBIDDEN);
    }
}
