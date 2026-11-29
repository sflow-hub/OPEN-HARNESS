use super::{
    api::{self, Call},
    auth::{self, Session},
    html::{self, Page},
};
use crate::App;
use axum::{
    Form,
    extract::{Query, State},
    http::HeaderMap,
    response::{IntoResponse, Redirect, Response},
};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;

fn board_path(board: &str) -> String {
    if api::valid_id(board) {
        format!("/ui/boards?board={board}")
    } else {
        "/ui/boards".into()
    }
}

fn run_label(state: &str) -> &'static str {
    match state {
        "queued" => "Queued",
        "running" => "Running",
        "waiting_approval" => "Needs approval",
        "waiting_input" => "Needs input",
        "completed" => "Completed",
        "failed" => "Failed",
        "cancelled" | "canceled" => "Stopped",
        _ => "",
    }
}

/// Starts an owned card that has just landed in the board's run stage, when the board's
/// "auto-run on drop" setting allows it. Returns the started run's id.
async fn auto_start(app: &App, task: &serde_json::Value) -> Option<Result<String, String>> {
    let id = task["id"].as_str()?;
    if task["ownerAgentId"].as_str().unwrap_or("").is_empty() || !task["activeRunId"].is_null() {
        return None;
    }
    let data = api::call(app, Call::Tasks, None).await.ok()?;
    let board = data["boards"]
        .as_array()?
        .iter()
        .find(|b| b["id"] == task["boardId"])?;
    let settings = &board["settings"];
    if settings["autoRunOnDrop"] == false || settings["runStageId"] != task["stageId"] {
        return None;
    }
    let rev = task["revision"].as_u64().unwrap_or(0);
    Some(
        api::call(
            app,
            Call::StartTask(id),
            Some(json!({"revision": rev, "idempotencyKey": format!("dashboard-{rev}")})),
        )
        .await
        .map(|started| started["run"]["id"].as_str().unwrap_or("").to_owned()),
    )
}

/// Turns an auto-start outcome into the notice shown on the board.
fn started_notice(back: &str, done: &str, outcome: Option<Result<String, String>>) -> String {
    match outcome {
        None => auth::flash_ok(back, done),
        Some(Ok(_)) => auth::flash_ok(back, &format!("{} The owner started on it.", done)),
        Some(Err(e)) => auth::flash_err(back, &format!("{done} It could not start: {e}")),
    }
}

fn owner_options(agents: &[serde_json::Value], owner: &str) -> String {
    let mut out = html::agent_options(agents, owner, Some("Unassigned"));
    // Keep an owner that is no longer listed, so saving the stage does not unassign it.
    if !owner.is_empty() && !agents.iter().any(|a| a["id"].as_str() == Some(owner)) {
        out.push_str(&html::option(owner, owner, true));
    }
    out
}

fn task_card(
    task: &serde_json::Value,
    stages: &[serde_json::Value],
    agents: &[serde_json::Value],
    session: &Session,
    board: &str,
    before: &str,
) -> String {
    let id = task["id"].as_str().unwrap_or("");
    let title = task["title"].as_str().unwrap_or(id);
    let stage = task["stageId"].as_str().unwrap_or("");
    let owner = task["ownerAgentId"].as_str().unwrap_or("");
    let run = task["activeRunId"].as_str().unwrap_or("");
    let rev = task["revision"].as_u64().unwrap_or(0).to_string();
    let owner_label = if owner.is_empty() {
        "Unassigned".into()
    } else {
        api::agent_name(agents, owner)
    };
    let state = run_label(task["runState"].as_str().unwrap_or(""));
    let badge = if state.is_empty() {
        String::new()
    } else {
        format!(
            r#"<span class="card-state" data-state="{}">{}</span>"#,
            html::attr(task["runState"].as_str().unwrap_or("")),
            state
        )
    };
    let mut actions = String::new();
    if run.is_empty() && !owner.is_empty() {
        actions.push_str(&html::post_button(
            "/ui/boards/task/start",
            &session.csrf,
            "Start",
            "primary",
            &[("taskId", id), ("revision", &rev), ("board", board)],
        ));
    }
    if !run.is_empty() {
        actions.push_str(&html::post_button(
            "/ui/boards/task/stop",
            &session.csrf,
            "Stop",
            "danger",
            &[("taskId", id), ("board", board)],
        ));
        actions.push_str(&format!(
            r#"<a class="subtle" href="/ui/jobs/{}">Watch</a>"#,
            html::attr(run)
        ));
    }
    actions.push_str(&html::post_button(
        "/ui/boards/task/approve",
        &session.csrf,
        "Approve",
        "subtle",
        &[("taskId", id), ("revision", &rev), ("board", board)],
    ));
    // The form works without JavaScript; boards.js drives the same form from drag and drop.
    let mut edit_form = String::new();
    if run.is_empty() {
        let options: String = stages
            .iter()
            .map(|s| {
                let sid = s["id"].as_str().unwrap_or("");
                html::option(sid, s["name"].as_str().unwrap_or(sid), sid == stage)
            })
            .collect();
        edit_form = format!(
            r#"<form method="post" action="/ui/boards/task/move" class="card-edit">{csrf}<input type="hidden" name="taskId" value="{id}" /><input type="hidden" name="board" value="{board}" /><input type="hidden" name="beforeId" value="{before}" /><input type="hidden" name="fromStageId" value="{stage}" /><input type="hidden" name="fromOwnerAgentId" value="{owner}" /><label><span class="sr-only">Owner of {title}</span><select name="ownerAgentId">{owners}</select></label><label><span class="sr-only">Stage of {title}</span><select name="stageId">{options}</select></label><button type="submit" class="subtle card-save">Save</button></form>"#,
            csrf = html::csrf_field(session),
            id = html::attr(id),
            board = html::attr(board),
            before = html::attr(before),
            stage = html::attr(stage),
            owner = html::attr(owner),
            title = html::esc(title),
            owners = owner_options(agents, owner),
        );
    }
    format!(
        r#"<li class="kanban-card" data-task="{id}"{draggable}><strong class="card-title">{title}</strong>{meta}{edit_form}<div class="card-actions">{actions}</div></li>"#,
        id = html::attr(id),
        draggable = if run.is_empty() {
            r#" draggable="true""#
        } else {
            ""
        },
        title = html::esc(title),
        // Movable cards show the owner in their select; locked cards show it as text.
        meta = if edit_form.is_empty() {
            format!(
                r#"<div class="card-meta"><span class="card-owner">{}</span>{badge}</div>"#,
                html::esc(&owner_label)
            )
        } else if badge.is_empty() {
            String::new()
        } else {
            format!(r#"<div class="card-meta">{badge}</div>"#)
        },
    )
}

pub async fn view(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    board_q: Option<&str>,
) -> Response {
    let agents = api::call(app, Call::Agents, None)
        .await
        .map(|v| api::agents_list(&v))
        .unwrap_or_default();
    let data = api::call(app, Call::Tasks, None).await;
    let (boards, tasks, err) = match data {
        Ok(v) => (
            v["boards"].as_array().cloned().unwrap_or_default(),
            v["tasks"].as_array().cloned().unwrap_or_default(),
            None,
        ),
        Err(e) => (vec![], vec![], Some(e)),
    };
    let active_boards: Vec<_> = boards
        .iter()
        .filter(|b| !b["archived"].as_bool().unwrap_or(false))
        .cloned()
        .collect();
    let selected = board_q
        .filter(|s| api::valid_id(s))
        .filter(|s| active_boards.iter().any(|b| b["id"].as_str() == Some(*s)))
        .or_else(|| active_boards.first().and_then(|b| b["id"].as_str()))
        .unwrap_or("");
    let selected_board = active_boards
        .iter()
        .find(|b| b["id"].as_str() == Some(selected));
    let board_tasks: Vec<_> = tasks
        .iter()
        .filter(|t| t["boardId"].as_str() == Some(selected))
        .filter(|t| !t["archived"].as_bool().unwrap_or(false))
        .collect();

    let mut switcher = String::new();
    for board in &active_boards {
        let id = board["id"].as_str().unwrap_or("");
        let total = tasks
            .iter()
            .filter(|t| t["boardId"].as_str() == Some(id))
            .filter(|t| !t["archived"].as_bool().unwrap_or(false))
            .count();
        switcher.push_str(&format!(
            r#"<a href="{href}" data-color="{color}"{current}>{name}<span class="count">{total}</span></a>"#,
            href = html::attr(&board_path(id)),
            color = html::attr(board["color"].as_str().unwrap_or("")),
            current = if id == selected {
                r#" aria-current="page""#
            } else {
                ""
            },
            name = html::esc(board["name"].as_str().unwrap_or(id)),
        ));
    }
    let archived = boards.len() - active_boards.len();
    if archived > 0 {
        switcher.push_str(&format!(
            r#"<span class="muted">{archived} archived</span>"#
        ));
    }

    let owners = html::agent_options(&agents, &session.agent, Some("Unassigned"));
    let kanban = if let Some(board) = selected_board {
        let stages: Vec<_> = board["stages"].as_array().cloned().unwrap_or_default();
        let name = board["name"].as_str().unwrap_or(selected);
        let mut columns = String::new();
        for stage in &stages {
            let sid = stage["id"].as_str().unwrap_or("");
            let sname = stage["name"].as_str().unwrap_or(sid);
            let cards: Vec<_> = board_tasks
                .iter()
                .filter(|t| t["stageId"].as_str() == Some(sid))
                .collect();
            let mut list = String::new();
            for (i, task) in cards.iter().enumerate() {
                let before = cards
                    .get(i + 1)
                    .and_then(|t| t["id"].as_str())
                    .unwrap_or("");
                list.push_str(&task_card(
                    task, &stages, &agents, &session, selected, before,
                ));
            }
            if list.is_empty() {
                list.push_str(r#"<li class="kanban-empty">No tasks</li>"#);
            }
            columns.push_str(&format!(
                r#"<section class="kanban-column" data-category="{category}" data-stage="{sid}" aria-labelledby="stage-{sid}">
          <header class="kanban-column-head"><h2 id="stage-{sid}">{sname}</h2><span class="kanban-count" aria-label="{n} {noun}">{n}</span></header>
          <ol class="kanban-cards">{list}</ol>
          <details class="add-card">
            <summary>Add a card</summary>
            <form method="post" action="/ui/boards/task" class="stack">
              {csrf}
              <input type="hidden" name="boardId" value="{board}" />
              <input type="hidden" name="stageId" value="{sid}" />
              <label>Title <input name="title" required /></label>
              <label>Owner <select name="ownerAgentId">{owners}</select></label>
              <button type="submit" class="primary">Add card</button>
            </form>
          </details>
        </section>"#,
                category = html::attr(stage["category"].as_str().unwrap_or("")),
                sid = html::attr(sid),
                sname = html::esc(sname),
                n = cards.len(),
                noun = if cards.len() == 1 { "task" } else { "tasks" },
                csrf = html::csrf_field(&session),
                board = html::attr(selected),
                owners = owners,
            ));
        }
        format!(
            r#"<div class="kanban" role="region" aria-label="{name} board" tabindex="0">{columns}</div><script src="/assets/boards.js" defer></script>"#,
            name = html::attr(name),
        )
    } else {
        r#"<div class="empty"><p class="muted">No boards yet. Create one to start a kanban.</p></div>"#
            .into()
    };

    let body = format!(
        r#"
    <section class="panel board-panel">
      <div class="row between">
        <h1>Boards</h1>
        <a class="subtle" href="{refresh}">Refresh</a>
      </div>
      <nav class="board-switcher" aria-label="Boards">{switcher}</nav>
      {kanban}
      <details class="card new-board"{new_open}>
        <summary>New board</summary>
        <form method="post" action="/ui/boards/create" class="stack">
          {csrf}
          <label>Name <input name="name" required /></label>
          <label>Description <input name="description" /></label>
          <label>Color
            <select name="color">
              <option>sage</option><option>blue</option><option>amber</option>
              <option>violet</option><option>rose</option><option>teal</option>
            </select>
          </label>
          <button type="submit" class="primary">Create board</button>
        </form>
      </details>
    </section>"#,
        refresh = html::attr(&board_path(selected)),
        new_open = if active_boards.is_empty() {
            " open"
        } else {
            ""
        },
        csrf = html::csrf_field(&session),
    );
    html::page(Page {
        title: "Boards",
        panel: "boards",
        status: auth::status_line(app),
        notice: err.map(|e| (e, "error".into())).or(notice),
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
    view(
        &app,
        session,
        auth::notice_from_query(&q),
        q.get("board").map(String::as_str),
    )
    .await
}

#[derive(Deserialize)]
pub struct BoardForm {
    pub csrf: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub color: String,
}

pub async fn create_board(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<BoardForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/boards", &msg)).into_response();
    }
    match api::call(
        &app,
        Call::CreateBoard,
        Some(json!({
            "name": form.name.trim(),
            "description": form.description.trim(),
            "color": form.color,
        })),
    )
    .await
    {
        Ok(created) => {
            let id = created["id"]
                .as_str()
                .or_else(|| created["board"]["id"].as_str())
                .unwrap_or("");
            Redirect::to(&auth::flash_ok(&board_path(id), "Board created.")).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err("/ui/boards", &e)).into_response(),
    }
}

#[derive(Deserialize)]
pub struct TaskForm {
    pub csrf: String,
    #[serde(rename = "boardId")]
    pub board_id: String,
    #[serde(rename = "stageId")]
    pub stage_id: String,
    pub title: String,
    #[serde(rename = "ownerAgentId", default)]
    pub owner_agent_id: String,
}

pub async fn create_task(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<TaskForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let back = board_path(form.board_id.trim());
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&back, &msg)).into_response();
    }
    let owner = form.owner_agent_id.trim();
    let payload = json!({
        "boardId": form.board_id.trim(),
        "stageId": form.stage_id.trim(),
        "title": form.title.trim(),
        "ownerAgentId": if owner.is_empty() { serde_json::Value::Null } else { json!(owner) },
    });
    match api::call(&app, Call::CreateTask, Some(payload)).await {
        Ok(task) => {
            let outcome = auto_start(&app, &task).await;
            Redirect::to(&started_notice(&back, "Task created.", outcome)).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err(&back, &e)).into_response(),
    }
}

#[derive(Deserialize)]
pub struct TaskAction {
    pub csrf: String,
    #[serde(rename = "taskId")]
    pub task_id: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub board: String,
}

pub async fn start_task(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<TaskAction>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let back = board_path(form.board.trim());
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&back, &msg)).into_response();
    }
    let rev: u64 = form.revision.parse().unwrap_or(0);
    match api::call(
        &app,
        Call::StartTask(form.task_id.trim()),
        // Keyed by revision so a double-submitted Start reuses the same run.
        Some(json!({"revision": rev, "idempotencyKey": format!("dashboard-{rev}")})),
    )
    .await
    {
        Ok(started) => {
            if let Some(id) = started["run"]["id"].as_str() {
                Redirect::to(&auth::flash_ok(&format!("/ui/jobs/{id}"), "Task started."))
                    .into_response()
            } else {
                Redirect::to(&auth::flash_ok(&back, "Task started.")).into_response()
            }
        }
        Err(e) => Redirect::to(&auth::flash_err(&back, &e)).into_response(),
    }
}

pub async fn stop_task(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<TaskAction>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let back = board_path(form.board.trim());
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&back, &msg)).into_response();
    }
    match api::call(&app, Call::StopTask(form.task_id.trim()), None).await {
        Ok(_) => Redirect::to(&auth::flash_ok(&back, "Task stop requested.")).into_response(),
        Err(e) => Redirect::to(&auth::flash_err(&back, &e)).into_response(),
    }
}

pub async fn approve_task(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<TaskAction>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let back = board_path(form.board.trim());
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&back, &msg)).into_response();
    }
    let rev: u64 = form.revision.parse().unwrap_or(0);
    match api::call(
        &app,
        Call::ApproveTask(form.task_id.trim()),
        Some(json!({"revision": rev})),
    )
    .await
    {
        Ok(_) => Redirect::to(&auth::flash_ok(&back, "Task approved.")).into_response(),
        Err(e) => Redirect::to(&auth::flash_err(&back, &e)).into_response(),
    }
}

#[derive(Deserialize)]
pub struct MoveForm {
    pub csrf: String,
    #[serde(rename = "taskId")]
    pub task_id: String,
    #[serde(rename = "stageId")]
    pub stage_id: String,
    #[serde(rename = "ownerAgentId", default)]
    pub owner_agent_id: Option<String>,
    #[serde(rename = "beforeId", default)]
    pub before_id: String,
    #[serde(rename = "fromStageId", default)]
    pub from_stage_id: String,
    #[serde(rename = "fromOwnerAgentId", default)]
    pub from_owner_agent_id: String,
    #[serde(default)]
    pub board: String,
}

pub async fn move_task(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<MoveForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let back = board_path(form.board.trim());
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&back, &msg)).into_response();
    }
    let mut payload = json!({"stageId": form.stage_id.trim()});
    // Omitting ownerAgentId keeps the owner; an empty choice unassigns the card.
    if let Some(owner) = form.owner_agent_id.as_deref().map(str::trim) {
        payload["ownerAgentId"] = if owner.is_empty() {
            serde_json::Value::Null
        } else {
            json!(owner)
        };
    }
    let before = form.before_id.trim();
    if !before.is_empty() {
        payload["beforeId"] = json!(before);
    }
    match api::call(&app, Call::MoveTask(form.task_id.trim()), Some(payload)).await {
        Ok(task) => {
            // Only a change of stage or owner triggers a run, never a plain reorder.
            let changed = task["stageId"].as_str() != Some(form.from_stage_id.trim())
                || task["ownerAgentId"].as_str().unwrap_or("") != form.from_owner_agent_id.trim();
            let outcome = if changed {
                auto_start(&app, &task).await
            } else {
                None
            };
            Redirect::to(&started_notice(&back, "Task updated.", outcome)).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err(&back, &e)).into_response(),
    }
}
