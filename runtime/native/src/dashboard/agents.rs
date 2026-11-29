use super::{
    api::{self, Call},
    auth::{self, Session},
    html::{self, Page},
};
use crate::App;
use axum::http::StatusCode;
use axum::{
    Form,
    extract::{Query, State},
    http::HeaderMap,
    response::{IntoResponse, Redirect, Response},
};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;

async fn directory(app: &App, session: Session, notice: Option<(String, String)>) -> Response {
    let agents = match api::call(app, Call::Agents, None).await {
        Ok(v) => api::agents_list(&v),
        Err(e) => {
            return html::page(Page {
                title: "Agents",
                panel: "agents",
                status: auth::status_line(app),
                notice: Some((e, "error".into())),
                session,
                body: String::new(),
                refresh: None,
            })
            .into_response();
        }
    };
    let mut rows = String::new();
    for agent in &agents {
        let id = agent["id"].as_str().unwrap_or("");
        let name = agent["name"].as_str().unwrap_or(id);
        let harness = agent["profile"]["harness"]
            .as_str()
            .or_else(|| agent["harness"].as_str())
            .unwrap_or("hermes");
        let select = if session.agent == id {
            r#"<span class="selected">Selected</span>"#.into()
        } else {
            html::post_button(
                "/ui/agents/select",
                &session.csrf,
                "Select",
                "select-agent",
                &[("agentId", id)],
            )
        };
        let jobs = html::post_button(
            "/ui/agents/select",
            &session.csrf,
            "Open jobs",
            "open-jobs",
            &[("agentId", id), ("next", "jobs")],
        );
        rows.push_str(&format!(
            r#"<tr>
              <th scope="row"><div class="identity">
                <span class="agent-mark" data-harness="{kind}" aria-hidden="true"></span>
                <span><strong>{name}</strong><small>{id}</small></span>
              </div></th>
              <td class="harness-name">{harness}</td>
              <td><div class="agent-actions">{select}{jobs}</div></td>
            </tr>"#,
            kind = html::attr(harness),
            name = html::esc(name),
            id = html::esc(id),
            harness = api::harness_label(harness),
        ));
    }
    let new_agent = r#"<a class="primary new-agent" href="/ui/agents?new=1">New agent</a>"#;
    let (action, directory) = if agents.is_empty() {
        (
            "",
            format!(
                r#"<div class="empty">
          <span class="agent-mark" aria-hidden="true"></span>
          <h2>No agents yet</h2><p class="muted">Create your first agent to run a job.</p>{new_agent}
        </div>"#
            ),
        )
    } else {
        (
            new_agent,
            format!(
                r#"<p class="intro">Select an agent for this workspace or open its jobs.</p>
          <table class="directory" aria-label="Agent directory">
          <thead><tr><th scope="col">Agent <span class="count">{}</span></th>
          <th scope="col">Harness</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
          <tbody>{rows}</tbody></table>"#,
                agents.len()
            ),
        )
    };
    let body = format!(
        r#"<section class="panel">
        <div class="directory-heading"><h1>Agents</h1>{action}</div>
        {directory}
      </section>"#
    );
    html::page(Page {
        title: "Agents",
        panel: "agents",
        status: auth::status_line(app),
        notice,
        session,
        body,
        refresh: None,
    })
    .into_response()
}

async fn create_view(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    draft: Option<&CreateForm>,
) -> Response {
    let model_connections = html::model_connection_options(app).await;
    let body = format!(
        r#"<section class="panel create-panel">
          <h1>New agent</h1>
          <form method="post" action="/ui/agents/create" class="stack card">
            {csrf}
            <div class="split">
              <label>Name <input name="name" maxlength="30" required autocomplete="off" value="{name}" /></label>
              <label>ID <input name="id" maxlength="80" placeholder="Optional" autocomplete="off" value="{id}" /></label>
            </div>
            <label>Harness <select name="harness" required>{harness}</select></label>
            {billing}
            <p class="muted plan-setup-help">After creation, enable worker launches in the profile to sign in with ChatGPT. This agent’s jobs, schedules, and handoffs will use your plan allowance.</p>
            <details{open}>
              <summary>Model connection</summary>
              <label class="api-model-field">Provider <input name="provider" list="model-providers" placeholder="Harness default" value="{provider}" /></label>
              <label>Model ID <input name="model" placeholder="Harness default" autocomplete="off" value="{model}" /></label>
              <label class="api-model-field">Credential ref <input name="credentialRef" list="model-credentials" autocomplete="off" value="{credential}" /></label>
              <label class="api-model-field">Base URL <input name="baseUrl" autocomplete="off" value="{base_url}" /></label>
            </details>
            <div class="row"><button type="submit" class="primary">Create agent</button>
              <a class="subtle" href="/ui/agents">Cancel</a></div>
          </form>
          {model_connections}
        </section>"#,
        csrf = html::csrf_field(&session),
        harness = html::harness_options(draft.map_or("hermes", |d| &d.harness)),
        billing = html::billing_field(draft.map_or("configured", |d| &d.model_auth)),
        name = html::attr(draft.map_or("", |d| &d.name)),
        id = html::attr(draft.map_or("", |d| &d.id)),
        provider = html::attr(draft.map_or("", |d| &d.provider)),
        model = html::attr(draft.map_or("", |d| &d.model)),
        credential = html::attr(draft.map_or("", |d| &d.credential_ref)),
        base_url = html::attr(draft.map_or("", |d| &d.base_url)),
        open = if draft.is_some() { " open" } else { "" },
    );
    html::page(Page {
        title: "New agent",
        panel: "agents",
        status: auth::status_line(app),
        notice,
        session,
        body,
        refresh: None,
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
    let notice = auth::notice_from_query(&q);
    if q.get("new").is_some_and(|value| value == "1") {
        create_view(&app, session, notice, None).await
    } else {
        directory(&app, session, notice).await
    }
}

#[derive(Deserialize)]
pub struct CreateForm {
    pub csrf: String,
    pub name: String,
    #[serde(default)]
    pub id: String,
    pub harness: String,
    #[serde(default, rename = "modelAuth")]
    pub model_auth: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default, rename = "credentialRef")]
    pub credential_ref: String,
    #[serde(default, rename = "baseUrl")]
    pub base_url: String,
}

pub async fn create(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<CreateForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/agents", &msg)).into_response();
    }
    let model_auth = super::profile::normalize_model_auth(&form.harness, &form.model_auth);
    let mut payload = json!({
        "modelAuth": model_auth,
        "name": form.name.trim(),
        "harness": form.harness.trim(),
    });
    let id = form.id.trim();
    if !id.is_empty() {
        payload["id"] = json!(id);
    }
    let mut model = serde_json::Map::new();
    if !form.model.trim().is_empty() {
        model.insert("model".into(), json!(form.model.trim()));
    }
    if model_auth != "chatgpt-plan" {
        for (key, value) in [
            ("provider", form.provider.trim()),
            ("credentialRef", form.credential_ref.trim()),
            ("baseUrl", form.base_url.trim()),
        ] {
            if !value.is_empty() {
                model.insert(key.to_owned(), json!(value));
            }
        }
    }
    let message = if model.contains_key("provider") && !model.contains_key("model") {
        "Enter a model ID for the selected provider.".into()
    } else {
        if !model.is_empty() {
            payload["model"] = model.into();
        }
        match api::call(&app, Call::CreateAgent, Some(payload)).await {
            Ok(agent) if model_auth == "chatgpt-plan" => {
                let id = agent["id"].as_str().unwrap_or("");
                let dest = format!("/ui/profile?agent={}", auth::enc_query(id));
                return Redirect::to(&auth::flash_ok(&dest, "Agent created. To sign in with ChatGPT, select Allow launches from the assigned worker and save the profile.")).into_response();
            }
            Ok(_) => {
                return Redirect::to(&auth::flash_ok("/ui/agents", "Agent created."))
                    .into_response();
            }
            Err(error) => error,
        }
    };
    let mut response =
        create_view(&app, session, Some((message, "error".into())), Some(&form)).await;
    *response.status_mut() = StatusCode::BAD_REQUEST;
    response
}

#[derive(Deserialize)]
pub struct SelectForm {
    pub csrf: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
    #[serde(default)]
    pub next: String,
}

pub async fn select(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<SelectForm>,
) -> Response {
    let Some(mut session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/agents", &msg)).into_response();
    }
    if !api::valid_id(form.agent_id.trim()) {
        return Redirect::to(&auth::flash_err("/ui/agents", "Invalid agent.")).into_response();
    }
    session.agent = form.agent_id.trim().to_owned();
    let dest = if form.next == "jobs" {
        auth::flash_ok("/ui/jobs", "Agent selected.")
    } else {
        auth::flash_ok("/ui/agents", "Agent selected.")
    };
    match auth::set_cookie_header(&app, &session) {
        Ok(cookie) => html::redirect_with_cookie(&dest, cookie),
        Err(e) => Redirect::to(&auth::flash_err("/ui/agents", &e)).into_response(),
    }
}
