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
pub(super) fn landing(app: &App, headers: &HeaderMap, address: SocketAddr) -> bool {
    if !local(headers, address) {
        return false;
    }
    let db = app.lock();
    match checkpoint(&db) {
        Ok(Some(p)) => p.run_state.as_deref() != Some("completed") || !p.has_answer,
        Ok(None) => db
            .query_row("SELECT NOT EXISTS(SELECT 1 FROM agent_profiles)", [], |r| {
                r.get(0)
            })
            .unwrap_or(false),
        Err(_) => false,
    }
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
    let (body, refresh) = match content(&app, &session).await {
        Ok(result) => result,
        Err(e) => (format!("<p>{}</p>", html::esc(&e.to_string())), false),
    };
    let body = format!(
        r#"<section class="panel"><h1>Set up this Mac</h1>{body}<p><a href="{PAGE}">Check again</a> · <a href="/ui/agents">Open workspace</a></p></section>"#
    );
    html::page(Page {
        title: "Set up",
        panel: "setup",
        status: auth::status_line(&app),
        notice: auth::notice_from_query(&query),
        session,
        body,
        refresh: refresh.then_some(3),
    })
    .into_response()
}

async fn content(app: &App, session: &Session) -> Result<(String, bool)> {
    let (ready, point, engine_job) = {
        let db = app.lock();
        let job: Option<String> = db.query_row(
            "SELECT state FROM native_onboarding WHERE id=1 AND action='start-container-engine'",
            [],
            |r| r.get(0),
        ).optional()?;
        (engine_ready(&db), checkpoint(&db)?, job)
    };
    let mut body = String::new();
    let mut refresh = false;
    if !ready {
        if cfg!(target_os = "macos") && !std::path::Path::new("/Applications/Docker.app").is_dir() {
            body.push_str(r#"<h2>Install Docker Desktop</h2><p>Open Harness needs a running container engine. <a href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noopener">Download Docker Desktop</a>, drag it into Applications, and open it. If you already use another Docker-compatible engine, start it instead.</p>"#);
            return Ok((body, true));
        }
        body.push_str("<h2>Start the container engine</h2><p>Open Harness uses Docker to run Codex on this computer.</p>");
        match engine_job.as_deref() {
            Some("running") => {
                body.push_str("<p>Starting the container engine…</p>");
                refresh = true;
            }
            Some("succeeded") => {
                body.push_str("<p>Waiting for Docker to report that its engine is running.</p>");
                body.push_str(&button(session, "engine", "Open Docker again"));
                refresh = true;
            }
            Some("failed") => {
                body.push_str("<p>Open Docker Desktop and wait for the engine to start, then check again.</p>");
                body.push_str(&button(session, "engine", "Try starting Docker again"));
            }
            _ => body.push_str(&button(session, "engine", "Start Docker")),
        }
        return Ok((body, refresh));
    }
    body.push_str("<p>Container engine connected.</p>");
    let Some(point) = point.filter(|p| p.has_agent) else {
        body.push_str("<h2>Create your first Codex agent</h2><p>Your assistant runs on this computer and uses your ChatGPT plan after you sign in. Creating it starts the Codex download.</p>");
        body.push_str(&button(session, "create", "Create assistant"));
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
                body.push_str("<p>The sign-in did not finish. Check your internet connection and start a new sign-in.</p>");
            }
            body.push_str(&button(session, "login", "Connect ChatGPT"));
        }
        return Ok((body, refresh));
    }
    body.push_str("<p>ChatGPT is connected.</p>");
    if install["state"] != "ready" {
        return Ok((body, refresh));
    }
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
    if step == "create" {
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
        return Ok(());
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
        "login" => {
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
