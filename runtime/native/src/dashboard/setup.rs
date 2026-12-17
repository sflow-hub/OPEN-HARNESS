use super::{
    api::{self, Call},
    auth::{self, Session},
    html::{self, Page},
};
use crate::{App, machines, profiles, runs};
use anyhow::{Context, Result, ensure};
use axum::{
    Form,
    extract::{ConnectInfo, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Redirect, Response},
};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, net::SocketAddr, time::Duration};

const PAGE: &str = "/ui/setup";
const TEST_PROMPT: &str =
    "Reply with the single word Ready to confirm this workspace can run a conversation.";

struct Checkpoint {
    agent: String,
    has_agent: bool,
    login: String,
    run: Option<String>,
    run_state: Option<String>,
    has_answer: bool,
}

fn checkpoint(db: &Connection) -> rusqlite::Result<Option<Checkpoint>> {
    db.query_row(
        "SELECT s.agent_id, p.id IS NOT NULL, s.login_state, r.id, r.state, length(trim(coalesce(r.result,''))) > 0
         FROM desktop_setup s LEFT JOIN agent_profiles p ON p.id=s.agent_id
         LEFT JOIN runs r ON r.id=s.test_run WHERE s.id=1",
        [],
        |r| {
            Ok(Checkpoint {
                agent: r.get(0)?,
                has_agent: r.get(1)?,
                login: r.get(2)?,
                run: r.get(3)?,
                run_state: r.get(4)?,
                has_answer: r.get(5)?,
            })
        },
    )
    .optional()
}

pub(super) fn local(headers: &HeaderMap, address: SocketAddr) -> bool {
    auth::loopback_peer(Some(address))
        && auth::loopback_host(headers)
        && !headers.keys().any(|name| {
            name.as_str() == "forwarded"
                || name.as_str().starts_with("x-forwarded-")
                || name.as_str().starts_with("tailscale-")
        })
}

/// Existing installations enter their workspace; a fresh or incomplete desktop setup resumes here.
pub(super) async fn needs_setup(app: &App) -> bool {
    let agent = {
        let db = app.lock();
        match checkpoint(&db) {
            Ok(Some(p)) if p.has_agent && engine_ready(&db) => p.agent,
            Ok(Some(_)) => return true,
            Ok(None) => {
                return db
                    .query_row("SELECT NOT EXISTS(SELECT 1 FROM agent_profiles)", [], |r| {
                        r.get(0)
                    })
                    .unwrap_or(false);
            }
            Err(_) => return false,
        }
    };
    !api::call(app, Call::AgentProfile(&agent), None)
        .await
        .is_ok_and(|data| {
            plan_on_this_mac(&data["profile"])
                && data["harnessInstallation"]["state"] == "ready"
                && data["workerAccess"]["state"] == "connected"
        })
}

fn guarded(app: &App, headers: &HeaderMap, address: SocketAddr) -> Option<Session> {
    if local(headers, address) {
        auth::session_from(app, headers)
    } else {
        None
    }
}

fn button(session: &Session, step: &str, label: &str) -> String {
    html::post_button(PAGE, &session.csrf, label, "primary", &[("step", step)])
}

fn engine_ready(db: &Connection) -> bool {
    machines::info(db, "local")
        .is_ok_and(|v| v["status"] == "online" && v["capabilities"]["container"] == true)
}

fn plan_on_this_mac(profile: &Value) -> bool {
    profile["harness"] == "codex"
        && profile["workerLaunch"] == true
        && profile["modelAuth"] == "chatgpt-plan"
        && matches!(
            profile["computer"]["machineId"].as_str(),
            Some("local" | "machine-local")
        )
}

pub async fn get(
    State(app): State<App>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(session) = guarded(&app, &headers, addr) else {
        return html::forbidden("Open setup in the desktop app on the coordinator computer.");
    };
    if query.contains_key("resume") && !needs_setup(&app).await {
        return Redirect::to("/ui/jobs?welcome=1").into_response();
    }
    let (body, refresh) = match content(&app, &session).await {
        Ok(result) => result,
        Err(e) => (format!("<p>{}</p>", html::esc(&e.to_string())), false),
    };
    let auto = if refresh || query.contains_key("resume") {
        "true"
    } else {
        "false"
    };
    let existing = checkpoint(&app.lock())
        .ok()
        .flatten()
        .is_some_and(|p| p.has_agent);
    let title = if existing {
        "Your workspace"
    } else {
        "Set up this Mac"
    };
    let draft = if existing {
        "Draft a message"
    } else {
        "Draft your first message"
    };
    let body = format!(
        r#"<section class="panel setup"><h1>{title}</h1>
        <div class="stack card" data-setup="{auto}">{body}</div>
        <label>{draft}<textarea data-first rows="3" maxlength="20000" placeholder="What would you like help with?"></textarea></label>
        <p class="muted">You’ll review your message in Chats before sending it.</p>
        <p><a href="{PAGE}?resume=1">Check again</a> · <a href="/ui/jobs?welcome=1">Open chats</a></p>
        <script defer src="/assets/setup.js"></script></section>"#
    );
    html::page(Page {
        title: "Set up",
        panel: "setup",
        status: auth::status_line(&app),
        notice: auth::notice_from_query(&query),
        session,
        body,
        refresh: None,
    })
    .into_response()
}

async fn content(app: &App, session: &Session) -> Result<(String, bool)> {
    let (ready, point, engine_job) = {
        let db = app.lock();
        let job = db
            .query_row(
                "SELECT state, unixepoch(updated_at) > unixepoch('now') - 90
                 FROM native_onboarding WHERE id=1 AND action='start-container-engine'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
            )
            .optional()?;
        (engine_ready(&db), checkpoint(&db)?, job)
    };
    let mut body = String::new();
    let mut refresh = false;
    if !ready {
        if std::env::var("OPEN_HARNESS_MANAGED_ENGINE").as_deref() == Ok("colima") {
            body.push_str("<h2>Getting your workspace ready</h2><p>Connecting to your private workspace on this Mac. If startup was interrupted, you can retry below.</p>");
            if !matches!(
                engine_job.as_ref().map(|(state, _)| state.as_str()),
                Some("running")
            ) {
                body.push_str(&button(session, "engine", "Retry connection"));
            }
            return Ok((body, true));
        }
        if cfg!(target_os = "macos") && !std::path::Path::new("/Applications/Docker.app").is_dir() {
            body.push_str(r#"<h2>Install Docker Desktop</h2><p>Open Harness needs a running container engine. <a href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noopener">Download Docker Desktop</a>, drag it into Applications, and open it. If you already use another Docker-compatible engine, start it instead.</p>"#);
            return Ok((body, true));
        }
        body.push_str("<h2>Start the container engine</h2><p>Open Harness uses Docker to run Codex on this computer.</p>");
        match engine_job.as_ref().map(|(state, _)| state.as_str()) {
            Some("running") => {
                body.push_str("<p>Starting the container engine…</p>");
            }
            Some("succeeded") => {
                refresh = engine_job.is_some_and(|(_, recent)| recent);
                if refresh {
                    body.push_str(
                        "<p>Waiting for Docker to report that its engine is running.</p>",
                    );
                } else {
                    body.push_str("<p>Docker is still unavailable. We’ll keep checking while you finish setup.</p>");
                }
                if cfg!(target_os = "macos") {
                    body.push_str("<p>Check Docker Desktop for a separate setup window or permission prompt. If you use another Docker-compatible engine, start it and check your active Docker context.</p>");
                }
                body.push_str(&button(session, "engine", "Open Docker again"));
            }
            Some("failed") => {
                body.push_str("<p>Open Docker Desktop and wait for the engine to start, then check again.</p>");
                body.push_str(&button(session, "engine", "Try starting Docker again"));
            }
            _ => body.push_str(&button(session, "engine", "Start Docker")),
        }
        return Ok((body, true));
    }
    let Some(point) = point.filter(|p| p.has_agent) else {
        body.push_str("<h2>Meet your assistant</h2><p>Sign in through your browser to use your ChatGPT plan. We’ll download Codex and prepare a private workspace on this Mac. Allow about 900 MB of disk space for the runtime. The download varies with existing files.</p>");
        body.push_str(&button(session, "start", "Continue with ChatGPT"));
        return Ok((body, false));
    };
    let data = api::call(app, Call::AgentProfile(&point.agent), None)
        .await
        .map_err(anyhow::Error::msg)?;
    ensure!(
        plan_on_this_mac(&data["profile"]),
        "The setup assistant’s settings have changed. Open its profile to select Codex, ChatGPT plan, this computer, and worker launches."
    );
    let install = &data["harnessInstallation"];
    match install["state"].as_str() {
        Some("ready") => body.push_str("<p>Codex is ready on this Mac.</p>"),
        Some("queued" | "installing") => {
            body.push_str("<h2>Preparing Codex</h2><p>The worker is downloading and building its runtime. You can close setup and come back.</p>");
            refresh = true;
        }
        _ => {
            body.push_str(&format!(
                "<h2>Prepare Codex</h2><p>{}</p>",
                html::esc(
                    install["detail"]
                        .as_str()
                        .unwrap_or("The worker needs the Codex runtime.")
                )
            ));
            body.push_str(&button(session, "install", "Prepare Codex"));
        }
    }
    if data["workerAccess"]["state"] != "connected" {
        body.push_str("<h2>Connect ChatGPT</h2><p>Approve this assistant in your browser. Its conversations, schedules, and handoffs can use your plan allowance.</p>");
        if point.login == "pending" {
            body.push_str("<p>Continue sign-in in your browser, then return here. This invitation expires after five minutes.</p>");
            refresh = true;
        } else {
            if point.login == "failed" || point.login == "interrupted" {
                body.push_str("<p>Sign-in expired or was interrupted. Your assistant is saved. Sign in again to continue.</p>");
            }
            body.push_str(&button(session, "login", "Sign in again"));
        }
        return Ok((body, refresh));
    }
    body.push_str("<p>ChatGPT is connected.</p>");
    if install["state"] != "ready" {
        return Ok((body, refresh));
    }
    body.push_str(r#"<h2>Ready to chat</h2><p><a class="primary" href="/ui/jobs?welcome=1">Open Chats</a></p><details><summary>Help and diagnostics</summary>"#);
    if let Some(run) = &point.run {
        body.push_str(&format!(
            r#"<p><a href="/ui/jobs/{}">Open test conversation</a></p>"#,
            html::attr(run)
        ));
    }
    match point.run_state.as_deref() {
        Some("completed") if point.has_answer => body.push_str(r#"<h2>Your workspace is ready</h2><p>Your assistant completed the test conversation.</p><p><a class="primary" href="/ui/phone">Connect my iPhone</a></p>"#),
        Some("queued"|"running"|"waiting_input"|"waiting_approval") => {
            body.push_str("<h2>Testing your workspace</h2><p>Open the conversation to follow progress or respond to a request.</p>");refresh=true;
        }
        _ => {
            body.push_str("<h2>Test your workspace</h2><p>Send a short message using your connected ChatGPT plan.</p>");
            if point.run.is_some() { body.push_str("<p>The previous test did not finish successfully. Open the conversation for details, then retry.</p>"); }
            body.push_str(&button(session,"test","Send test message"));
        }
    }
    body.push_str("</details>");
    Ok((body, refresh))
}

#[derive(Deserialize)]
pub struct Action {
    csrf: String,
    step: String,
}

pub async fn action(
    State(app): State<App>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Form(form): Form<Action>,
) -> Response {
    let Some(session) = guarded(&app, &headers, addr) else {
        return html::forbidden("Open setup in the desktop app on the coordinator computer.");
    };
    if !crate::machines::secure_eq(&form.csrf, &session.csrf)
        || (headers.contains_key("origin") && !auth::origin_matches_host(&headers))
    {
        return html::forbidden("Reload the setup page and try again.");
    }
    match apply(&app, &form.step).await {
        Ok(()) if matches!(form.step.as_str(), "start" | "login" | "install" | "engine") => {
            Redirect::to("/ui/setup?resume=1").into_response()
        }
        Ok(()) => Redirect::to(PAGE).into_response(),
        Err(error) => Redirect::to(&auth::flash_err(PAGE, &error.to_string())).into_response(),
    }
}

async fn apply(app: &App, step: &str) -> Result<()> {
    if step == "engine" {
        api::call(
            app,
            Call::StartContainerEngine,
            Some(json!({"action":"start-container-engine"})),
        )
        .await
        .map_err(anyhow::Error::msg)?;
        return Ok(());
    }
    ensure!(
        engine_ready(&app.lock()),
        "Start the container engine and check again."
    );
    if matches!(step, "create" | "start") {
        let point = {
            let db = app.lock();
            db.execute(
                "INSERT OR IGNORE INTO desktop_setup(id,agent_id) VALUES(1,?)",
                [format!("assistant-{}", crate::id())],
            )?;
            checkpoint(&db)?.context("Could not start setup.")?
        };
        if !point.has_agent {
            let draft = json!({
                "id": point.agent,
                "name": "Assistant",
                "harness": "codex",
                "modelAuth": "chatgpt-plan",
                "workerLaunch": true,
            });
            let result = api::call(app, Call::CreateAgent, Some(draft)).await;
            if let Err(message) = result {
                ensure!(
                    checkpoint(&app.lock())?.is_some_and(|p| p.has_agent),
                    "{message}"
                );
            }
        }
        if step == "create" {
            return Ok(());
        }
    }
    let point = checkpoint(&app.lock())?
        .filter(|p| p.has_agent)
        .context("Create the setup assistant first.")?;
    let profile = api::call(app, Call::AgentProfile(&point.agent), None)
        .await
        .map_err(anyhow::Error::msg)?;
    ensure!(
        plan_on_this_mac(&profile["profile"]),
        "The assistant’s profile changed. Check its worker and model settings."
    );
    match step {
        "install" => {
            api::call(app, Call::InstallHarness(&point.agent), None)
                .await
                .map_err(anyhow::Error::msg)?;
        }
        "login" | "start" => {
            if profile["workerAccess"]["state"] == "connected" {
                return Ok(());
            }
            let started = app.lock().execute(
                "UPDATE desktop_setup SET login_state='pending' WHERE id=1 AND login_state!='pending'", []
            )?;
            if started == 1 {
                let task = app.clone();
                tokio::spawn(async move {
                    let login =
                        open_harness_runner::worker_local::desktop_login(&task.root, &point.agent);
                    let success = tokio::time::timeout(Duration::from_secs(330), login)
                        .await
                        .is_ok_and(|r| r.is_ok());
                    if let Err(error) = task.lock().execute(
                        "UPDATE desktop_setup SET login_state=? WHERE id=1",
                        [if success { "idle" } else { "failed" }],
                    ) {
                        eprintln!("Could not save setup progress: {error}");
                    }
                });
            }
        }
        "test" => {
            ensure!(
                profile["harnessInstallation"]["state"] == "ready",
                "Wait for the Codex installation to finish."
            );
            let db = app.lock();
            let tx = db.unchecked_transaction()?;
            let agent = &point.agent;
            let connected: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM worker_plan_bindings WHERE agent_id=? AND machine_id='machine-local' AND auth_state='connected')",
                [agent], |r| r.get(0)
            )?;
            ensure!(
                plan_on_this_mac(&profiles::snapshot(&tx, agent)?) && connected,
                "Connect the assistant to ChatGPT on this Mac."
            );
            let current = checkpoint(&tx)?.context("Setup workspace changed.")?;
            let can_retry = match current.run_state.as_deref() {
                None | Some("failed" | "cancelled" | "interrupted") => true,
                Some("completed") => !current.has_answer,
                _ => false,
            };
            if can_retry {
                let run = runs::create(&tx, &json!({"agentId":agent,"prompt":TEST_PROMPT}))?;
                tx.execute(
                    "UPDATE desktop_setup SET test_run=? WHERE id=1",
                    [run["id"].as_str().context("Missing test conversation.")?],
                )?;
            }
            tx.commit()?;
        }
        _ => anyhow::bail!("Choose an available setup step."),
    }
    Ok(())
}
