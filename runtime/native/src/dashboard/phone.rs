//! Desktop settings for remote phone access: enable, invite by QR, confirm, list, revoke.
//!
//! Every mutation needs a dashboard session and its CSRF token. The invitation secret appears
//! in the local QR and manual pairing text of a single no-store response: never in a URL, a
//! redirect, a log line, browser storage, or the database (which keeps only its digest).
use super::{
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
    let (overview, error) = match phone::overview(app) {
        Ok(v) => (v, None),
        Err(e) => (
            serde_json::json!({"enabled":false,"phones":[]}),
            Some(e.to_string()),
        ),
    };
    let enabled = overview["enabled"] == true;

    let csrf = &session.csrf;
    let switch = if enabled {
        html::post_button(&format!("{PATH}/disable"), csrf, "Turn off", "danger", &[])
    } else {
        html::post_button(
            &format!("{PATH}/enable"),
            csrf,
            "Set up private HTTPS",
            "primary",
            &[],
        )
    };
    let invite_form = if !enabled {
        String::new()
    } else {
        html::post_button(
            &format!("{PATH}/invite"),
            csrf,
            "Pair a phone",
            "primary",
            &[],
        )
    };
    let qr = invitation.unwrap_or_default();
    let mut waiting = String::new();
    let mut paired = String::new();
    let mut past = String::new();
    for phone in overview["phones"].as_array().into_iter().flatten() {
        let peer = phone["peer"].as_str().unwrap_or("");
        let name = phone["name"].as_str().unwrap_or("Phone");
        let meta = format!("Fingerprint {}", fingerprint(peer));
        let fields = [("peer", peer)];
        match phone["state"].as_str() {
            Some("pending") => waiting.push_str(&html::list_item(
                name,
                &meta,
                &(html::post_button(
                    &format!("{PATH}/confirm"),
                    csrf,
                    "Confirm",
                    "primary",
                    &fields,
                ) + &html::post_button(
                    &format!("{PATH}/revoke"),
                    csrf,
                    "Reject",
                    "danger",
                    &fields,
                )),
            )),
            Some("paired") => paired.push_str(&html::list_item(
                name,
                &format!(
                    "{meta} · confirmed {}",
                    phone["confirmedAt"].as_str().unwrap_or("")
                ),
                &html::post_button(&format!("{PATH}/revoke"), csrf, "Revoke", "danger", &fields),
            )),
            _ => past.push_str(&html::list_item(name, &format!("{meta} · revoked"), "")),
        }
    }
    let section = |title: &str, items: &str, empty: &str| {
        let items = if items.is_empty() {
            format!(r#"<li><div class="muted">{}</div></li>"#, html::esc(empty))
        } else {
            items.to_owned()
        };
        format!(
            r#"<section class="card stack"><h2>{}</h2><ul class="list">{items}</ul></section>"#,
            html::esc(title)
        )
    };
    let body = format!(
        r#"<section class="panel">
      <div class="row between"><h1>Remote Access</h1><a class="subtle" href="{PATH}">Refresh</a></div>
      <section class="card stack">
        <h2>Remote access is {state}</h2>
        <p class="muted">Install <a href="https://tailscale.com/download">Tailscale</a> on both devices and sign into the same network. Enable MagicDNS and HTTPS in the <a href="https://login.tailscale.com/admin/dns">tailnet DNS settings</a>. Keep this Mac awake while using your phone. A confirmed phone can view conversations, start jobs and respond to approval requests. A phone can pair only with a short-lived invitation shown here, and only after you confirm it. Turning access off cancels invitations and pending requests, and stops every phone until you turn it on again.</p>
        <div class="row">{switch}{invite_form}</div>
      </section>
      {qr}
      {waiting}
      {paired}
      {past}
    </section>"#,
        state = if enabled { "on" } else { "off" },
        waiting = section(
            "Waiting for your confirmation",
            &waiting,
            "No phone is waiting. Confirm only when the phone shows this exact fingerprint."
        ),
        paired = section("Paired phones", &paired, "No phones are paired."),
        past = if past.is_empty() {
            String::new()
        } else {
            section("Revoked", &past, "")
        },
    );
    private(html::page(Page {
        title: "Remote Access",
        panel: "phone",
        status: auth::status_line(app),
        notice: error.map(|e| (e, "error".into())).or(notice),
        session,
        body,
        refresh: None,
    }))
}

pub async fn get(
    State(app): State<App>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    view(&app, session, auth::notice_from_query(&q), None)
}

#[derive(Deserialize)]
pub struct Action {
    #[serde(default)]
    pub csrf: String,
    #[serde(default)]
    pub peer: String,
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
        let guide = e.downcast_ref::<phone_https::ServePermission>().map(|p| format!(
            r#"<section class="card"><a href="https://login.tailscale.com/f/serve?node={}" target="_blank" rel="noopener">Review Serve permission for this Mac</a><p>After approval, choose Set up private HTTPS again.</p></section>"#, html::attr(&p.0)));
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
        "Remote access is off. Invitations and pending requests were cancelled.",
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
    done(phone::confirm(&app, f.peer.trim()), "Phone confirmed.")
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
