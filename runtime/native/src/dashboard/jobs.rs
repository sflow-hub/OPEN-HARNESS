use super::{
    api::{self, Call},
    auth::{self, Session},
    html::{self, Page},
};
use crate::App;
use axum::{
    Form,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

fn active(state: &str) -> bool {
    matches!(
        state,
        "queued" | "running" | "waiting_approval" | "waiting_input"
    )
}

fn format_event(item: &Value) -> String {
    let kind = item["type"].as_str().unwrap_or("event");
    let payload = &item["payload"];
    match kind {
        "message.delta" | "message.complete" => payload["text"]
            .as_str()
            .or_else(|| payload["delta"].as_str())
            .or_else(|| payload["content"].as_str())
            .unwrap_or("")
            .to_owned(),
        "tool.start" | "tool.progress" | "tool.generating" => format!(
            "→ {}: {}",
            payload["name"]
                .as_str()
                .or_else(|| payload["tool"].as_str())
                .unwrap_or("tool"),
            payload["preview"]
                .as_str()
                .or_else(|| payload["detail"].as_str())
                .unwrap_or("running")
        ),
        "tool.complete" => format!(
            "✓ {}: {}",
            payload["name"]
                .as_str()
                .or_else(|| payload["tool"].as_str())
                .unwrap_or("tool"),
            payload["result"]
                .as_str()
                .or_else(|| payload["preview"].as_str())
                .unwrap_or("done")
        ),
        "approval.request" => format!(
            "⚠ approval: {}",
            payload["command"]
                .as_str()
                .or_else(|| payload["description"].as_str())
                .unwrap_or("Hermes requests approval.")
        ),
        "approval.resolved" => format!(
            "approval {}",
            payload["decision"].as_str().unwrap_or("resolved")
        ),
        "run.completed" => {
            let mut s = String::new();
            if let Some(r) = payload["result"].as_str() {
                s.push_str(r);
                s.push('\n');
            }
            s.push_str("— completed —");
            s
        }
        "run.failed" | "run.interrupted" | "run.cancelled" => {
            format!("— {kind}: {} —", payload["error"].as_str().unwrap_or(""))
        }
        _ => kind.to_owned(),
    }
}

pub async fn view(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    watch: Option<&str>,
    page_n: usize,
) -> Response {
    view_with_draft(app, session, notice, watch, page_n, None).await
}

async fn view_with_draft(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    watch: Option<&str>,
    page_n: usize,
    draft: Option<&SubmitForm>,
) -> Response {
    let mut notice = notice;
    let agents = api::call(app, Call::Agents, None)
        .await
        .map(|v| api::agents_list(&v))
        .unwrap_or_default();
    let (runs, load_err) = match api::call(app, Call::Runs, None).await {
        Ok(v) => (v["runs"].as_array().cloned().unwrap_or_default(), None),
        Err(e) => (vec![], Some(e)),
    };
    let mut threads = Vec::new();
    let mut titles = HashMap::new();
    for run in &runs {
        let thread_id = run["conversation_id"]
            .as_str()
            .unwrap_or_else(|| run["id"].as_str().unwrap_or(""));
        let agent = run["agent_id"]
            .as_str()
            .or_else(|| run["agentId"].as_str())
            .unwrap_or("");
        if titles
            .insert((agent, thread_id), run["prompt"].as_str().unwrap_or(""))
            .is_none()
        {
            threads.push(run);
        }
    }
    let start = page_n.saturating_mul(api::PAGE_SIZE);
    let mut list = String::new();
    for run in threads.iter().skip(start).take(api::PAGE_SIZE) {
        let id = run["id"].as_str().unwrap_or("");
        let agent = run["agent_id"]
            .as_str()
            .or_else(|| run["agentId"].as_str())
            .unwrap_or("");
        let state = run["state"].as_str().unwrap_or("");
        let prompt = titles[&(agent, run["conversation_id"].as_str().unwrap_or(id))];
        let prompt = if prompt.chars().count() > 80 {
            format!("{}…", prompt.chars().take(80).collect::<String>())
        } else {
            prompt.to_owned()
        };
        let meta = format!("{} · {state}", api::agent_name(&agents, agent));
        let mut actions = String::new();
        if active(state) {
            actions.push_str(&html::post_button(
                "/ui/jobs/stop",
                &session.csrf,
                "Stop",
                "danger",
                &[("runId", id)],
            ));
        }
        list.push_str(&format!(r#"<li><a href="/ui/jobs/{}"><strong>{}</strong><span class="meta">{}</span></a>{actions}</li>"#,
            html::attr(id),html::esc(&prompt),html::esc(&meta)));
    }
    if list.is_empty() {
        list.push_str(
            r#"<li class="muted">Your conversations on this Mac and iPhone will appear here.</li>"#,
        );
    }
    let mut pager = String::new();
    if page_n > 0 {
        pager.push_str(&format!(
            r#"<a class="subtle" href="/ui/jobs?page={}">Newer</a>"#,
            page_n - 1
        ));
    }
    if start + api::PAGE_SIZE < threads.len() {
        pager.push_str(&format!(
            r#"<a class="subtle" href="/ui/jobs?page={}">Older</a>"#,
            page_n + 1
        ));
    }

    let refresh_href = watch
        .filter(|s| api::valid_id(s))
        .map(|id| format!("/ui/jobs/{id}"))
        .unwrap_or_else(|| "/ui/jobs".into());
    let mut watch_meta = String::from("none");
    let mut log = String::new();
    let mut approval = String::new();
    let mut conversation = String::new();
    let mut refresh = None;
    let mut stop_watch = String::new();
    let mut handoff = String::new();

    if let Some(run_id) = watch.filter(|s| api::valid_id(s)) {
        match api::call(app, Call::RunEvents(run_id, 0), None).await {
            Ok(snapshot) => {
                let run = &snapshot["run"];
                let state = run["state"].as_str().unwrap_or("");
                watch_meta = format!("{} · {state}", run["id"].as_str().unwrap_or(run_id));
                if let Some(turns) = snapshot["turns"].as_array() {
                    if cfg!(target_os = "macos") {
                        handoff = html::post_button(
                            "/ui/phone/nearby",
                            &session.csrf,
                            "Continue on iPhone",
                            "subtle",
                            &[("step", "continue"), ("run", run_id)],
                        );
                    }
                    let last = turns.last().unwrap_or(run);
                    let latest = last["id"].as_str().unwrap_or(run_id);
                    let busy = active(last["state"].as_str().unwrap_or(state));
                    conversation.push_str(&format!(
                        r#"<section class="thread" data-latest="/ui/jobs/{}" data-busy="{busy}"><h2>Conversation</h2>"#,
                        html::attr(latest)
                    ));
                    for turn in turns {
                        conversation.push_str(&format!("<article><strong>You</strong><pre>{}</pre><strong>Assistant</strong><pre>{}</pre></article>",html::esc(turn["prompt"].as_str().unwrap_or("")),html::esc(turn["result"].as_str().unwrap_or_else(||turn["state"].as_str().unwrap_or("")))));
                    }
                    if latest != run_id && draft.is_none() {
                        conversation.push_str(&format!(
                            r#"<a href="/ui/jobs/{}">Open latest turn</a>"#,
                            html::attr(latest)
                        ));
                    } else if !busy || draft.is_some() {
                        if latest != run_id {
                            notice = Some((
                                "A newer turn exists. Review it above your draft before sending."
                                    .into(),
                                "error".into(),
                            ));
                        }
                        let button = if busy {
                            r#"<button class="primary" disabled>Waiting for reply…</button>"#
                        } else {
                            r#"<button class="primary">Send reply</button>"#
                        };
                        conversation.push_str(&format!(r#"<form method="post" action="/ui/jobs/submit" class="stack">{}<input type="hidden" name="agentId" value="{}"><input type="hidden" name="replyToRunId" value="{}"><label>Reply<textarea name="prompt" required maxlength="20000" placeholder="Continue this conversation…">{}</textarea></label>{button}</form>"#,html::csrf_field(&session),html::attr(run["agent_id"].as_str().unwrap_or("")),html::attr(latest),html::esc(draft.map_or("",|d|d.prompt.as_str()))));
                    }
                    conversation.push_str(
                        r#"</section><script defer src="/assets/conversation.js"></script>"#,
                    );
                }
                if active(state) {
                    stop_watch = html::post_button(
                        "/ui/jobs/stop",
                        &session.csrf,
                        "Stop",
                        "danger",
                        &[("runId", run_id)],
                    );
                    if draft.is_none() {
                        refresh = Some(2);
                    }
                }
                for item in snapshot["events"].as_array().into_iter().flatten() {
                    let line = format_event(item);
                    if !line.is_empty() {
                        log.push_str(&html::esc(&line));
                        log.push('\n');
                    }
                    if state == "waiting_approval" && item["type"] == "approval.request" {
                        let approval_id = item["payload"]["approvalId"].as_str().unwrap_or("");
                        let detail = item["payload"]["command"]
                            .as_str()
                            .or_else(|| item["payload"]["description"].as_str())
                            .unwrap_or("Hermes requests approval.");
                        let agent = run["agent_id"]
                            .as_str()
                            .or_else(|| run["agentId"].as_str())
                            .unwrap_or("");
                        approval = format!(
                            r#"<div class="approval"><strong>{} needs approval</strong><p>{}</p><div class="row">{}{}</div></div>"#,
                            html::esc(&api::agent_name(&agents, agent)),
                            html::esc(detail),
                            html::post_button(
                                "/ui/jobs/approval",
                                &session.csrf,
                                "Deny",
                                "subtle",
                                &[
                                    ("runId", run_id),
                                    ("approvalId", approval_id),
                                    ("decision", "deny")
                                ]
                            ),
                            html::post_button(
                                "/ui/jobs/approval",
                                &session.csrf,
                                "Approve once",
                                "primary",
                                &[
                                    ("runId", run_id),
                                    ("approvalId", approval_id),
                                    ("decision", "approve")
                                ]
                            ),
                        );
                    }
                }
                if log.is_empty() {
                    log = html::esc(&format!("Watching {run_id}"));
                }
            }
            Err(e) => log = html::esc(&format!("watch error: {e}")),
        }
    }

    let mut agent_options = html::agent_options(&agents, &session.agent, None);
    if draft.is_some()
        && !session.agent.is_empty()
        && !agents.iter().any(|agent| agent["id"] == session.agent)
    {
        agent_options.push_str(&html::option(
            &session.agent,
            &format!("{} (unavailable)", session.agent),
            true,
        ));
    }
    let new_chat = if watch.is_some() && !conversation.is_empty() {
        r#"<a class="primary" href="/ui/jobs">New chat</a>"#.to_owned()
    } else {
        String::new()
    };
    let compose = if !new_chat.is_empty() && (draft.is_none() || conversation.contains("<textarea"))
    {
        String::new()
    } else if agents.is_empty() && draft.is_none() {
        r#"<p>Set up your assistant to start your first chat.</p><a class="primary" href="/ui/setup">Set up this Mac</a>"#.to_owned()
    } else {
        let reply = draft
            .and_then(|d| d.reply_to.as_deref())
            .filter(|s| api::valid_id(s));
        let target = reply
            .map(|id| {
                format!(
                    r#"<input type="hidden" name="replyToRunId" value="{}">"#,
                    html::attr(id)
                )
            })
            .unwrap_or_default();
        let agent = if agents.len() == 1 && draft.is_none() {
            format!(
                r#"<input type="hidden" name="agentId" value="{}">"#,
                html::attr(agents[0]["id"].as_str().unwrap_or(""))
            )
        } else {
            format!(
                r#"<label>Agent <select name="agentId" required>{agent_options}</select></label>"#
            )
        };
        format!(
            r#"<form method="post" action="/ui/jobs/submit" class="stack card composer">
          {csrf}{target}{agent}
          <label>{label}<textarea name="prompt" data-first rows="3" placeholder="What would you like help with?" required maxlength="20000">{prompt}</textarea></label>
          <div class="row between"><a class="subtle" href="/ui/files?scope=shared#upload" target="_blank" rel="noopener">Upload shared files</a><button type="submit" class="primary">Send</button></div>
        </form><script defer src="/assets/setup.js"></script>"#,
            csrf = html::csrf_field(&session),
            label = if reply.is_some() { "Reply" } else { "New chat" },
            prompt = html::esc(draft.map_or("", |d| d.prompt.as_str()))
        )
    };
    let history = if watch.is_none() {
        format!(
            r#"<h2>Recent chats</h2><div data-chat-list><ul class="list chats">{list}</ul><div class="row">{pager}</div></div><script defer src="/assets/conversation.js"></script>"#
        )
    } else {
        String::new()
    };
    let body = format!(
        r#"<section class="panel chat">
          <div class="row between">
            <h1>Chats</h1><div class="row">{stop_watch}{handoff}{new_chat}</div>
          </div>
          {approval}{conversation}{compose}{history}
          <details class="card"><summary>Advanced</summary>
            <div class="row"><a class="subtle" href="{refresh_href}">Refresh</a>{stop_all}</div>
            <h2>Activity · {watch_meta}</h2><pre class="log" aria-live="polite">{log}</pre>
          </details>
        </section>"#,
        refresh_href = html::attr(&refresh_href),
        watch_meta = html::esc(&watch_meta),
        stop_all = html::post_button(
            "/ui/jobs/stop-all",
            &session.csrf,
            "Stop all",
            "danger",
            &[]
        ),
    );

    html::page(Page {
        title: "Chats",
        panel: "jobs",
        status: auth::status_line(app),
        notice: load_err.map(|e| (e, "error".into())).or(notice),
        session,
        body,
        refresh,
    })
    .into_response()
}

pub async fn approvals(State(app): State<App>, headers: HeaderMap) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let data = match api::call(&app, Call::Runs, None).await {
        Ok(data) => data,
        Err(e) => return html::forbidden(&e),
    };
    let mut list = String::new();
    for run in data["runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["state"] == "waiting_approval")
    {
        let title: String = run["prompt"]
            .as_str()
            .unwrap_or("Request")
            .chars()
            .take(100)
            .collect();
        list.push_str(&html::list_item(
            &title,
            "Waiting for your review",
            &format!(
                r#"<a class="primary" href="/ui/jobs/{}">Review</a>"#,
                html::attr(run["id"].as_str().unwrap_or(""))
            ),
        ));
    }
    if list.is_empty() {
        list.push_str("<li class=\"muted\">No requests waiting for you.</li>");
    }
    html::page(Page {
        title: "Approvals",
        panel: "approvals",
        status: auth::status_line(&app),
        notice: None,
        session,
        body: format!(
            r#"<section class="panel"><h1>Approvals</h1><ul class="list">{list}</ul></section>"#
        ),
        refresh: Some(10),
    })
    .into_response()
}

pub async fn get(
    State(app): State<App>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let page_n = q.get("page").and_then(|s| s.parse().ok()).unwrap_or(0usize);
    view(&app, session, auth::notice_from_query(&q), None, page_n).await
}

pub async fn watch(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    view(
        &app,
        session,
        auth::notice_from_query(&q),
        Some(id.as_str()),
        0,
    )
    .await
}

#[derive(Deserialize)]
pub struct SubmitForm {
    pub csrf: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
    pub prompt: String,
    #[serde(rename = "replyToRunId")]
    pub reply_to: Option<String>,
}

async fn rejected_submission(
    app: &App,
    session: Session,
    form: &SubmitForm,
    error: String,
) -> Response {
    let mut response = view_with_draft(
        app,
        session.clone(),
        Some((error, "error".into())),
        form.reply_to.as_deref(),
        0,
        Some(form),
    )
    .await;
    *response.status_mut() = StatusCode::BAD_REQUEST;
    if let Ok(cookie) = auth::set_cookie_header(app, &session) {
        response
            .headers_mut()
            .insert(axum::http::header::SET_COOKIE, cookie);
    }
    response
}

pub async fn submit(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<SubmitForm>,
) -> Response {
    let Some(mut session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/jobs", &msg)).into_response();
    }
    let agent = form.agent_id.trim();
    if !api::valid_id(agent) {
        return rejected_submission(&app, session, &form, "Select an agent.".into()).await;
    }
    session.agent = agent.to_owned();
    let result = api::call(
        &app,
        Call::CreateRun,
        Some(json!({"agentId": agent, "prompt": form.prompt.trim(),"replyToRunId":form.reply_to})),
    )
    .await;
    match result {
        Ok(run) => {
            let id = run["id"].as_str().unwrap_or("");
            let dest = format!("/ui/jobs/{id}");
            match auth::set_cookie_header(&app, &session) {
                Ok(cookie) => html::redirect_with_cookie(&dest, cookie),
                Err(_) => Redirect::to(&dest).into_response(),
            }
        }
        Err(e) => rejected_submission(&app, session, &form, e).await,
    }
}

#[derive(Deserialize)]
pub struct StopForm {
    pub csrf: String,
    #[serde(rename = "runId")]
    pub run_id: String,
}

pub async fn stop(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<StopForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/jobs", &msg)).into_response();
    }
    let id = form.run_id.trim();
    match api::call(&app, Call::StopRun(id), None).await {
        Ok(_) => Redirect::to(&auth::flash_ok(
            &format!("/ui/jobs/{id}"),
            "Stop requested.",
        ))
        .into_response(),
        Err(e) => Redirect::to(&auth::flash_err("/ui/jobs", &e)).into_response(),
    }
}

pub async fn stop_all(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let csrf = form.get("csrf").map(String::as_str).unwrap_or("");
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, csrf) {
        return Redirect::to(&auth::flash_err("/ui/jobs", &msg)).into_response();
    }
    match api::call(&app, Call::StopAllRuns, None).await {
        Ok(v) => {
            let n = v["stopped"].as_u64().unwrap_or(0);
            Redirect::to(&auth::flash_ok("/ui/jobs", &format!("Stopped {n} run(s).")))
                .into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err("/ui/jobs", &e)).into_response(),
    }
}

#[derive(Deserialize)]
pub struct ApprovalForm {
    pub csrf: String,
    #[serde(rename = "runId")]
    pub run_id: String,
    #[serde(rename = "approvalId")]
    pub approval_id: String,
    pub decision: String,
}

pub async fn approval(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<ApprovalForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/jobs", &msg)).into_response();
    }
    let id = form.run_id.trim();
    let decision = match form.decision.as_str() {
        "deny" => "deny",
        "approve" => "approve",
        _ => {
            return Redirect::to(&auth::flash_err(
                &format!("/ui/jobs/{id}"),
                "Choose approve or deny.",
            ))
            .into_response();
        }
    };
    match api::call(
        &app,
        Call::Approval(id),
        Some(json!({"approvalId": form.approval_id.trim(), "decision": decision})),
    )
    .await
    {
        Ok(_) => {
            let msg = if decision == "deny" {
                "Denied."
            } else {
                "Approved."
            };
            Redirect::to(&auth::flash_ok(&format!("/ui/jobs/{id}"), msg)).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err(&format!("/ui/jobs/{id}"), &e)).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        http::{HeaderValue, header},
        routing::post,
    };
    use rusqlite::Connection;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn unknown_approval_decisions_never_reach_the_coordinator() -> anyhow::Result<()> {
        let decisions = Arc::new(Mutex::new(Vec::<String>::new()));
        let received = decisions.clone();
        let router = Router::new().route(
            "/v1/runs/run-1/approval",
            post(move |Json(value): Json<Value>| {
                let received = received.clone();
                async move {
                    received
                        .lock()
                        .unwrap()
                        .push(value["decision"].as_str().unwrap().to_owned());
                    Json(json!({"ok":true}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let root = tempfile::tempdir()?;
        let app = App {
            root: Arc::new(root.path().to_owned()),
            db: Arc::new(Mutex::new(Connection::open_in_memory()?)),
            token: Arc::new("test-control".into()),
            local_url: Arc::new(url.clone()),
            shutdown: tokio::sync::watch::channel(false).0,
        };
        let session = Session {
            exp: chrono::Utc::now().timestamp() + 300,
            csrf: "test-csrf".into(),
            agent: "worker".into(),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!(
                "oh_session={}",
                auth::encode_cookie(&app, &session).unwrap()
            ))?,
        );
        headers.insert(
            header::HOST,
            HeaderValue::from_str(url.strip_prefix("http://").unwrap())?,
        );
        headers.insert(header::ORIGIN, HeaderValue::from_str(&url)?);
        for decision in ["", "typo", "Approve"] {
            approval(
                State(app.clone()),
                headers.clone(),
                Form(ApprovalForm {
                    csrf: session.csrf.clone(),
                    run_id: "run-1".into(),
                    approval_id: "approval-1".into(),
                    decision: decision.into(),
                }),
            )
            .await;
        }
        let unexpected = decisions.lock().unwrap().clone();
        assert!(
            unexpected.is_empty(),
            "Invalid approval values were forwarded: {unexpected:?}"
        );
        for decision in ["approve", "deny"] {
            approval(
                State(app.clone()),
                headers.clone(),
                Form(ApprovalForm {
                    csrf: session.csrf.clone(),
                    run_id: "run-1".into(),
                    approval_id: "approval-1".into(),
                    decision: decision.into(),
                }),
            )
            .await;
        }
        server.abort();
        assert_eq!(*decisions.lock().unwrap(), ["approve", "deny"]);
        Ok(())
    }
}
