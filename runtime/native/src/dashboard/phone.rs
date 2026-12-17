//! Desktop settings for remote phone access: enable, invite by QR, confirm, list, revoke.
//!
//! Every mutation needs a dashboard session and its CSRF token. The invitation secret appears
//! in the local QR and manual pairing text of a single no-store response: never in a URL, a
//! redirect, a log line, browser storage, or the database (which keeps only its digest).
use super::{
    api,
    auth::{self, Session},
    html::{self, Page},
};
use crate::{App, machines, phone, phone_https};
use axum::{
    Form,
    extract::{Query, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Redirect, Response},
};
use qrcode::{QrCode, render::svg};
use serde::Deserialize;
use std::collections::HashMap;

const PATH: &str = "/ui/phone";

/// Groups of eight so the operator can compare the full fingerprint with the phone's.
pub fn router() -> axum::Router<App> {
    use axum::routing::{get, post};
    axum::Router::new()
        .route(PATH, get(self::get))
        .route("/ui/phone/nearby", post(change))
        .route("/ui/phone/enable", post(enable))
        .route("/ui/phone/disable", post(disable))
        .route("/ui/phone/invite", post(invite))
        .route("/ui/phone/confirm", post(confirm))
        .route("/ui/phone/revoke", post(revoke))
        .route_layer(axum::middleware::from_fn(local_only))
}
async fn local_only(
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !super::setup::local(req.headers(), peer) {
        return axum::http::StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}

fn fingerprint(peer: &str) -> String {
    peer.as_bytes()
        .chunks(8)
        .filter_map(|c| std::str::from_utf8(c).ok())
        .collect::<Vec<_>>()
        .join(" ")
}

fn qr_svg(payload: &str) -> Result<String, String> {
    let code = QrCode::new(payload.as_bytes()).map_err(|e| e.to_string())?;
    let image = code
        .render::<svg::Color>()
        .min_dimensions(280, 280)
        .quiet_zone(true)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build();
    // Drop any XML prolog so the element embeds directly in HTML.
    image
        .find("<svg")
        .map(|start| image[start..].to_owned())
        .ok_or_else(|| "Could not draw the pairing code.".to_owned())
}

/// The QR text is compact JSON: {v:2, desktop:<private HTTPS origin>, invite:<secret>, name}.
fn qr_payload(desktop: &str, invite: &str) -> Result<String, String> {
    let quote = |s: &str| serde_json::to_string(s).map_err(|e| e.to_string());
    Ok(format!(
        r#"{{"v":2,"desktop":{},"invite":{},"name":"Open Harness"}}"#,
        quote(desktop)?,
        quote(invite)?
    ))
}

fn invitation_markup(desktop: &str, secret: &str, expires: &str) -> Result<String, String> {
    let payload = qr_payload(desktop, secret)?;
    let svg = qr_svg(&payload)?;
    Ok(format!(
        r#"<section class="card stack"><h2>Scan with the Open Harness phone app</h2>
        <figure role="img" aria-label="Pairing QR code">{svg}</figure>
        <details><summary>Pair manually</summary>
        <label>Copy this invitation into the phone app<textarea readonly spellcheck="false" rows="4">{}</textarea></label></details>
        <p class="muted">This invitation can be used once and expires at {}. After scanning, choose Refresh to see the phone. Compare its fingerprint before confirming.</p></section>"#,
        html::esc(&payload),
        html::esc(expires)
    ))
}

fn private(page: impl IntoResponse) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::PRAGMA, "no-cache"),
        ],
        page,
    )
        .into_response()
}

fn view(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    invitation: Option<String>,
) -> Response {
    let overview = match phone::overview(app) {
        Ok(o) => o,
        Err(_) => {
            return html::forbidden(
                "Could not read your devices. Reopen Open Harness and try again.",
            );
        }
    };
    let nearby = crate::nearby::info(app);
    let csrf = &session.csrf;
    let button = |step: &str, label: &str, class: &str, peer: &str| {
        html::post_button(
            "/ui/phone/nearby",
            csrf,
            label,
            class,
            &[("step", step), ("peer", peer)],
        )
    };
    let mut waiting = String::new();
    let mut paired = String::new();
    let mut local_count = 0;
    for p in overview["phones"].as_array().into_iter().flatten() {
        let peer = p["peer"].as_str().unwrap_or_default();
        let name = p["name"].as_str().unwrap_or("iPhone");
        let local = p["nearby"] == 1;
        let fields = [("peer", peer)];
        let remove = |label| html::post_button("/ui/phone/revoke", csrf, label, "danger", &fields);
        if p["state"] == "pending" {
            let code = if local {
                p["comparison"].as_str().unwrap_or_default().to_owned()
            } else {
                fingerprint(peer)
            };
            let note = if local {
                "This iPhone can read chats and send messages that start work using your plan. Approvals stay on this Mac."
            } else {
                "This phone can read chats, start work and review requests."
            };
            let confirm = html::post_button(
                "/ui/phone/confirm",
                csrf,
                if local {
                    "Numbers match · Pair"
                } else {
                    "Confirm"
                },
                "primary",
                &[("peer", peer), ("comparison", &code)],
            );
            waiting += &format!(
                r#"<section class="card pairing"><div class="ohmark">H</div><h2>Pair {}?</h2>
              <p>Only continue if the {} on both devices matches.</p><strong class="comparison">{}</strong>
              <p class="muted">{note}</p><div class="row">{}{confirm}</div></section>"#,
                html::esc(name),
                if local { "number" } else { "fingerprint" },
                html::esc(&code),
                remove("Reject")
            );
        } else if p["state"] == "paired" {
            let approvals = p["approvals"] == 1;
            if local {
                local_count += 1
            }
            let grant = if approvals {
                button("restrict", "Remove approval access", "subtle", peer)
            } else {
                button("allow", "Allow approvals", "subtle", peer)
            };
            let meta = format!(
                "{} · {}",
                if local { "Nearby" } else { "Private HTTPS" },
                if approvals {
                    "Chats and approvals"
                } else {
                    "Chats only"
                }
            );
            paired += &html::list_item(name, &meta, &(grant + &remove("Remove device")));
        }
    }
    let open = nearby["open"] == true;
    let service = nearby["service"].as_str();
    let expiry = if open {
        format!(
            r#"<span class="muted" data-until="{}"></span><script defer src="/assets/devices.js"></script>"#,
            nearby["expires"].as_i64().unwrap_or_default()
        )
    } else {
        String::new()
    };
    let retry = if !open
        && nearby["expires"] != 0
        && let Some(run) = nearby["handoff"].as_str().filter(|s| api::valid_id(s))
    {
        html::post_button(
            "/ui/phone/nearby",
            csrf,
            "Create new invitation",
            "primary",
            &[("step", "begin"), ("run", run)],
        )
    } else {
        String::new()
    };
    let local_panel = if !cfg!(target_os = "macos") {
        String::new()
    } else if open && waiting.is_empty() {
        let hint=nearby["problem"].as_str().unwrap_or("In Open Harness on your iPhone, tap Find my Mac and choose the name above. Use the same Wi-Fi network. Allow Local Network access if asked.");
        format!(
            r#"<section class="card pairing"><div class="ohmark">H</div><h2>{}</h2><p>{}</p><p class="muted">Waiting for iPhone…</p>{}</section>"#,
            html::esc(service.unwrap_or("Starting nearby discovery…")),
            html::esc(hint),
            button("cancel", "Cancel pairing", "subtle", "")
        )
    } else if !open {
        let toggle = if local_count == 0 {
            String::new()
        } else if nearby["enabled"] == true {
            button("stop", "Turn off nearby access", "subtle", "")
        } else {
            button("resume", "Resume nearby access", "subtle", "")
        };
        let problem = nearby["problem"].as_str().unwrap_or("");
        format!(
            r#"<section class="card stack"><h2>Connect an iPhone</h2><p>Pair over Wi-Fi, without a camera or VPN. Keep this Mac awake while using your iPhone.</p>
         <div class="row">{}{toggle}</div><span role="status">{}</span></section>"#,
            button("begin", "Add iPhone", "primary", ""),
            html::esc(problem)
        )
    } else {
        String::new()
    };
    if paired.is_empty() {
        paired = "<li class=\"muted\">No phones paired yet.</li>".into()
    }
    let away = if local_count > 0 && nearby["enabled"] == true {
        let switch = if nearby["relay"] == true {
            button("local", "Use nearby only", "subtle", "")
        } else {
            button("away", "Enable encrypted relay", "primary", "")
        };
        format!(
            r#"<details class="card"><summary>Use away from home · {}</summary><p>Allow paired nearby devices to connect over the internet. Iroh relays can see device network addresses, public identifiers and traffic timing. Chats stay encrypted between devices. While nearby, open Devices on your iPhone and choose Use encrypted relay. Choose Test cellular to verify access before leaving. Leave Open Harness running. While the relay is on, the app asks macOS to keep this Mac awake on power. The display can still sleep and lock.</p>{switch}</details>"#,
            if nearby["relay"] == true { "On" } else { "Off" }
        )
    } else {
        String::new()
    };
    let enabled = overview["enabled"] == true;
    let legacy = if enabled {
        html::post_button("/ui/phone/invite", csrf, "Pair a phone", "primary", &[])
            + &html::post_button("/ui/phone/disable", csrf, "Turn off HTTPS", "danger", &[])
    } else {
        html::post_button(
            "/ui/phone/enable",
            csrf,
            "Set up private HTTPS",
            "primary",
            &[],
        )
    };
    let body = format!(
        r#"<section class="panel"><div class="row between"><h1>Devices</h1><a class="subtle" href="{PATH}">Refresh</a></div>
        {waiting}{expiry}{retry}{local_panel}{}<section class="card stack"><h2>Paired phones</h2><ul class="list">{paired}</ul></section>{away}
        <details class="card" {}><summary>Advanced · Tailscale</summary>
        <h2>Tailscale HTTPS is {}</h2><p>Install <a href="https://tailscale.com/download">Tailscale</a> on both devices. Sign in to the same network. Approve the VPN directly on your unlocked iPhone. Check MagicDNS and HTTPS in <a href="https://login.tailscale.com/admin/dns">DNS settings</a>. This uses a separate pairing on port 9443. Keep Funnel off for private access. Public certificate logs include the Mac’s Tailscale name. A phone using the encrypted relay can stay paired without Tailscale.</p>
        <div class="row">{legacy}</div></details></section>"#,
        invitation.clone().unwrap_or_default(),
        if enabled || invitation.is_some() || !cfg!(target_os = "macos") {
            "open"
        } else {
            ""
        },
        if enabled { "on" } else { "off" }
    );
    private(html::page(Page {
        title: "Devices",
        panel: "phone",
        status: auth::status_line(app),
        notice,
        session,
        body,
        refresh: None,
    }))
}

#[derive(Deserialize)]
struct Change {
    csrf: String,
    step: String,
    #[serde(default)]
    run: String,
    #[serde(default)]
    peer: String,
}
async fn change(State(app): State<App>, headers: HeaderMap, Form(f): Form<Change>) -> Response {
    if let Err(r) = authorize(&app, &headers, &f.csrf) {
        return r.into_response();
    }
    match crate::nearby::configure(&app, &f.step, &f.run, &f.peer) {
        Ok(())
            if f.step == "continue"
                && api::valid_id(&f.run)
                && crate::nearby::info(&app)["open"] != true =>
        {
            Redirect::to(&auth::flash_ok(
                &format!("/ui/jobs/{}", f.run),
                "Continue this chat in Open Harness on your iPhone.",
            ))
            .into_response()
        }
        Ok(()) => Redirect::to(if matches!(f.step.as_str(), "begin" | "continue") {
            "/ui/phone?pairing=1"
        } else {
            PATH
        })
        .into_response(),
        Err(e) => Redirect::to(&auth::flash_err(PATH, &e.to_string())).into_response(),
    }
}
pub async fn get(
    State(app): State<App>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let notice = if q.contains_key("pairing") && crate::nearby::info(&app)["open"] != true {
        Some((
            "The invitation expired. No access was granted. Create a new invitation to try again."
                .into(),
            "error".into(),
        ))
    } else {
        auth::notice_from_query(&q)
    };
    view(&app, session, notice, None)
}

#[derive(Deserialize)]
pub struct Action {
    #[serde(default)]
    pub csrf: String,
    #[serde(default)]
    pub peer: String,
    #[serde(default)]
    pub comparison: String,
}

/// Session plus a CSRF token that must match; a present Origin must also match the Host.
fn authorize(app: &App, headers: &HeaderMap, csrf: &str) -> Result<Session, Redirect> {
    let Some(session) = auth::session_from(app, headers) else {
        return Err(Redirect::to("/"));
    };
    let origin_ok = !headers.contains_key(header::ORIGIN) || auth::origin_matches_host(headers);
    if !origin_ok || csrf.is_empty() || !machines::secure_eq(csrf, &session.csrf) {
        return Err(Redirect::to(&auth::flash_err(
            PATH,
            "This form could not be verified. Reload the page and try again.",
        )));
    }
    Ok(session)
}

fn done(result: Result<(), crate::ApiError>, message: &str) -> Response {
    match result {
        Ok(()) => Redirect::to(&auth::flash_ok(PATH, message)).into_response(),
        Err(e) => Redirect::to(&auth::flash_err(PATH, &e.to_string())).into_response(),
    }
}

pub async fn enable(State(app): State<App>, headers: HeaderMap, Form(f): Form<Action>) -> Response {
    let session = match authorize(&app, &headers, &f.csrf) {
        Ok(s) => s,
        Err(r) => return r.into_response(),
    };
    if let Err(e) = phone_https::endpoint(&app, true).await {
        let guide = e.downcast_ref::<phone_https::ServePermission>().map(|p| {
            let (href, label) = if p.0.is_empty() {
                ("https://login.tailscale.com/admin/dns".to_string(), "Review HTTPS Certificates in DNS settings")
            } else {
                (format!("https://login.tailscale.com/f/serve?node={}", html::attr(&p.0)), "Review Serve permission for this Mac")
            };
            format!(r#"<section class="card"><a href="{href}" rel="noreferrer noopener">{label}</a><p>For private access, leave <strong>Tailscale Funnel</strong> unchecked. Enable only HTTPS. This lets people on your Tailscale network request certificates for their devices. Certified names appear in permanent public logs. Return here and choose Set up private HTTPS again.</p></section>"#)
        });
        return view(&app, session, Some((e.to_string(), "error".into())), guide);
    }
    done(
        phone::set_enabled(&app, true),
        "Private HTTPS verified. You can now pair your iPhone.",
    )
}

pub async fn disable(
    State(app): State<App>,
    headers: HeaderMap,
    Form(f): Form<Action>,
) -> Response {
    if let Err(r) = authorize(&app, &headers, &f.csrf) {
        return r.into_response();
    }
    done(
        phone::set_enabled(&app, false),
        "Tailscale HTTPS access is off. Its invitations and pending requests were cancelled.",
    )
}

/// Returns the invitation directly (no redirect) so the secret exists only in this response.
pub async fn invite(State(app): State<App>, headers: HeaderMap, Form(f): Form<Action>) -> Response {
    let session = match authorize(&app, &headers, &f.csrf) {
        Ok(s) => s,
        Err(r) => return r.into_response(),
    };
    let desktop = match phone_https::endpoint(&app, false).await {
        Ok(origin) => origin,
        Err(e) => return Redirect::to(&auth::flash_err(PATH, &format!("{e:#}"))).into_response(),
    };
    let made = phone::issue_invitation(&app)
        .map_err(|e| e.to_string())
        .and_then(|(secret, expires)| invitation_markup(&desktop, &secret, &expires));
    match made {
        Ok(invitation) => view(&app, session, None, Some(invitation)),
        Err(e) => Redirect::to(&auth::flash_err(PATH, &e)).into_response(),
    }
}

pub async fn confirm(
    State(app): State<App>,
    headers: HeaderMap,
    Form(f): Form<Action>,
) -> Response {
    if let Err(r) = authorize(&app, &headers, &f.csrf) {
        return r.into_response();
    }
    let state = crate::nearby::info(&app);
    let matched = phone::overview(&app).ok().is_some_and(|o| {
        o["phones"]
            .as_array()
            .is_some_and(|a| a.iter().any(|p| p["peer"] == f.peer && p["nearby"] == 1))
    });
    let result = phone::confirm(&app, f.peer.trim(), &f.comparison);
    if result.is_ok()
        && matched
        && let Some(id) = state["handoff"].as_str().filter(|s| api::valid_id(s))
    {
        return Redirect::to(&auth::flash_ok(
            &format!("/ui/jobs/{id}"),
            "iPhone connected. Continue on either device.",
        ))
        .into_response();
    }
    done(result, "Phone confirmed.")
}

pub async fn revoke(State(app): State<App>, headers: HeaderMap, Form(f): Form<Action>) -> Response {
    if let Err(r) = authorize(&app, &headers, &f.csrf) {
        return r.into_response();
    }
    done(
        phone::revoke(&app, f.peer.trim()),
        "Phone revoked and disconnected.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qr_is_local_svg_with_compact_payload() {
        let key = "a".repeat(64);
        let payload = qr_payload(&key, "abc_DEF-123").unwrap();
        assert_eq!(
            payload,
            format!(r#"{{"v":2,"desktop":"{key}","invite":"abc_DEF-123","name":"Open Harness"}}"#)
        );
        let svg = qr_svg(&payload).unwrap();
        assert!(svg.starts_with("<svg"));
        assert!(!svg.contains("<image") && !svg.contains("href"));
    }

    #[test]
    fn fingerprint_shows_every_character() {
        let peer = "0123456789abcdef".repeat(4);
        assert_eq!(fingerprint(&peer).replace(' ', ""), peer);
    }
}
