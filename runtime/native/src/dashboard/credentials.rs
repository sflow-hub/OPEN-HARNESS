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

/// One entry per choice in the "What are you adding?" dropdown. `reference` is the slot agents
/// read by default for that provider (`harnesses::default_credential_ref`); saving there is
/// what makes a new key work without also editing every agent.
struct Kind {
    id: &'static str,
    name: &'static str,
    provider: &'static str,
    reference: &'static str,
    field: &'static str,
    placeholder: &'static str,
    help: &'static str,
}

const KINDS: &[Kind] = &[
    Kind {
        id: "openai",
        name: "OpenAI API key",
        provider: "openai",
        reference: "OPENAI_API_KEY",
        field: "API key",
        placeholder: "sk-…",
        help: "Create a key at platform.openai.com under API keys.",
    },
    Kind {
        id: "anthropic",
        name: "Anthropic API key",
        provider: "anthropic",
        reference: "ANTHROPIC_API_KEY",
        field: "API key",
        placeholder: "sk-ant-…",
        help: "Create a key at console.anthropic.com under API keys.",
    },
    Kind {
        id: "xai",
        name: "xAI API key",
        provider: "xai",
        reference: "XAI_API_KEY",
        field: "API key",
        placeholder: "xai-…",
        help: "Create a key at console.x.ai under API keys.",
    },
    Kind {
        id: "openrouter",
        name: "OpenRouter API key",
        provider: "openrouter",
        reference: "OPENROUTER_API_KEY",
        field: "API key",
        placeholder: "sk-or-…",
        help: "Create a key at openrouter.ai under Keys.",
    },
    Kind {
        id: "local",
        name: "Local model key",
        provider: "local",
        reference: "",
        field: "API key",
        placeholder: "",
        help: "The key your local OpenAI-compatible server expects.",
    },
    Kind {
        id: "custom",
        name: "Custom endpoint key",
        provider: "custom",
        reference: "",
        field: "API key",
        placeholder: "",
        help: "The key for an OpenAI-compatible endpoint you host or rent.",
    },
    Kind {
        id: "slack",
        name: "Slack bot token",
        provider: "slack",
        reference: "SLACK_BOT_TOKEN",
        field: "Bot token",
        placeholder: "xoxb-…",
        help: "In your Slack app, open OAuth & Permissions and copy the Bot User OAuth Token.",
    },
    Kind {
        id: "other",
        name: "Other secret",
        provider: "",
        reference: "",
        field: "Value",
        placeholder: "",
        help: "Any other secret an agent connector needs.",
    },
];

fn kind(id: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|k| k.id == id)
}

fn has_ref(rows: &[serde_json::Value], reference: &str) -> bool {
    rows.iter().any(|r| r["ref"] == reference)
}

fn picker(selected: Option<&Kind>) -> String {
    let mut options = html::option("", "Choose a type…", selected.is_none());
    for k in KINDS {
        options.push_str(&html::option(
            k.id,
            k.name,
            selected.is_some_and(|s| s.id == k.id),
        ));
    }
    // A GET form so choosing a type works without JavaScript; credentials.js submits on change.
    format!(
        r#"<form method="get" action="/ui/credentials" class="stack card credential-picker">
        <p class="step">Step 1 of 2</p>
        <h2>Add a credential</h2>
        <label>What are you adding? <select name="type" required>{options}</select></label>
        <button type="submit" class="subtle">Continue</button>
      </form><script src="/assets/credentials.js" defer></script>"#
    )
}

fn details_card(
    k: &Kind,
    session: &Session,
    rows: &[serde_json::Value],
    draft_label: Option<&str>,
) -> String {
    let default_taken = rows.iter().any(|r| r["label"] == k.name);
    let label = draft_label.unwrap_or(if default_taken { "" } else { k.name });
    let target = if k.reference.is_empty() {
        "It gets its own reference. Choose it under Credential ref in an agent's settings."
            .to_owned()
    } else if has_ref(rows, k.reference) {
        format!(
            "{} is already saved, so this one gets its own reference. To change the key agents use by default, choose Replace on {} below instead.",
            k.reference, k.reference
        )
    } else {
        format!(
            "Saved as {}, which agents using {} read by default.",
            k.reference,
            k.name
                .trim_end_matches(" API key")
                .trim_end_matches(" bot token")
        )
    };
    let (name_focus, value_focus) = if label.is_empty() {
        (" autofocus", "")
    } else {
        ("", " autofocus")
    };
    format!(
        r#"<form method="post" action="/ui/credentials/create" class="stack card credential-details" aria-labelledby="credential-details-title">
        <p class="step">Step 2 of 2</p>
        <h2 id="credential-details-title">{name}</h2>
        <p class="muted">{help}</p>
        {csrf}
        <input type="hidden" name="type" value="{id}" />
        <label>Name <input name="label" required maxlength="60" value="{label}"{name_focus} /></label>
        <label>{field} <input name="value" type="password" required autocomplete="off" placeholder="{placeholder}"{value_focus} /></label>
        <p class="muted credential-target">{target}</p>
        <div class="row">
          <button type="submit" class="primary">Save credential</button>
          <a class="subtle" href="/ui/credentials">Cancel</a>
        </div>
      </form>"#,
        name = html::esc(k.name),
        help = html::esc(k.help),
        csrf = html::csrf_field(session),
        id = html::attr(k.id),
        label = html::attr(label),
        field = html::esc(k.field),
        placeholder = html::attr(k.placeholder),
        target = html::esc(&target),
    )
}

async fn view(
    app: &App,
    session: Session,
    notice: Option<(String, String)>,
    rotate: Option<&str>,
    adding: Option<&'static Kind>,
    draft_label: Option<&str>,
) -> Response {
    let data = api::call(app, Call::Credentials, None).await;
    let (rows, err) = match data {
        Ok(v) => (
            v["credentials"].as_array().cloned().unwrap_or_default(),
            None,
        ),
        Err(e) => (vec![], Some(e)),
    };
    let mut list = String::new();
    for row in &rows {
        let reference = row["ref"].as_str().unwrap_or("");
        let label = row["label"].as_str().unwrap_or(reference);
        let provider = row["provider"].as_str().unwrap_or("");
        let provider = KINDS
            .iter()
            .find(|k| !provider.is_empty() && k.provider == provider)
            .map_or(if provider.is_empty() { "any" } else { provider }, |k| {
                k.name
            });
        let present = if row["present"].as_bool().unwrap_or(false) {
            "present"
        } else {
            "missing"
        };
        let meta = format!("{reference} · {provider} · {present}");
        let actions = format!(
            "{}{}",
            html::post_button(
                "/ui/credentials/rotate-form",
                &session.csrf,
                "Replace",
                "subtle",
                &[("ref", reference)]
            ),
            html::post_button(
                "/ui/credentials/delete",
                &session.csrf,
                "Delete",
                "danger",
                &[("ref", reference)]
            )
        );
        list.push_str(&html::list_item(label, &meta, &actions));
    }
    if list.is_empty() {
        list.push_str(r#"<li><div class="muted">No credentials saved.</div></li>"#);
    }
    let rotate_box = rotate
        .filter(|s| api::valid_ref(s))
        .map(|r| {
            format!(
                r#"<form method="post" action="/ui/credentials/rotate" class="stack card">
        <h2>Replace value</h2>
        {csrf}
        <p class="muted">{ref}</p>
        <input type="hidden" name="ref" value="{ref_attr}" />
        <label>New value <input name="value" type="password" required autocomplete="off" /></label>
        <div class="row">
          <button type="submit" class="primary">Replace</button>
          <a class="subtle" href="/ui/credentials">Cancel</a>
        </div>
      </form>"#,
                csrf = html::csrf_field(&session),
                ref = html::esc(r),
                ref_attr = html::attr(r),
            )
        })
        .unwrap_or_default();
    let details = adding
        .map(|k| details_card(k, &session, &rows, draft_label))
        .unwrap_or_default();

    let body = format!(
        r#"
    <section class="panel">
      <div class="row between">
        <h1>Credentials</h1>
        <a class="subtle" href="/ui/credentials">Refresh</a>
      </div>
      <p class="muted">Secret values are write-only. This page never displays them after save.</p>
      <div class="stack credential-flow">{picker}{details}</div>
      <ul class="list">{list}</ul>
      {rotate_box}
    </section>"#,
        picker = picker(adding),
        details = details,
        list = list,
        rotate_box = rotate_box,
    );
    html::page(Page {
        title: "Credentials",
        panel: "credentials",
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
    let rotate = q.get("rotate").map(String::as_str);
    let adding = q.get("type").and_then(|t| kind(t));
    let draft_label = q.get("label").map(String::as_str);
    view(
        &app,
        session,
        auth::notice_from_query(&q),
        rotate,
        adding,
        draft_label,
    )
    .await
}

#[derive(Deserialize)]
pub struct CreateForm {
    pub csrf: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    pub value: String,
}

pub async fn create(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<CreateForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    let Some(k) = kind(form.kind.trim()) else {
        return Redirect::to(&auth::flash_err(
            "/ui/credentials",
            "Choose what kind of credential you are adding.",
        ))
        .into_response();
    };
    let label = form.label.trim();
    // Failed saves reopen the same card with the name kept; the secret is never echoed back.
    let retry = format!(
        "/ui/credentials?type={}&label={}",
        k.id,
        auth::enc_query(label)
    );
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err(&retry, &msg)).into_response();
    }
    let mut body = json!({"label": label, "provider": k.provider, "value": form.value});
    if !k.reference.is_empty() {
        match api::call(&app, Call::Credentials, None).await {
            Ok(v)
                if !has_ref(
                    v["credentials"].as_array().map_or(&[][..], |a| a),
                    k.reference,
                ) =>
            {
                body["ref"] = json!(k.reference);
            }
            Ok(_) => {}
            Err(e) => return Redirect::to(&auth::flash_err(&retry, &e)).into_response(),
        }
    }
    match api::call(&app, Call::CreateCredential, Some(body)).await {
        Ok(saved) => {
            let reference = saved["ref"].as_str().unwrap_or("");
            let msg = if !k.reference.is_empty() && reference == k.reference {
                format!("Saved {label} as {reference}. Agents pick it up automatically.")
            } else {
                format!(
                    "Saved {label} as {reference}. Choose it under Credential ref in an agent's settings."
                )
            };
            Redirect::to(&auth::flash_ok("/ui/credentials", &msg)).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err(&retry, &e)).into_response(),
    }
}

#[derive(Deserialize)]
pub struct RefForm {
    pub csrf: String,
    #[serde(rename = "ref")]
    pub reference: String,
}

pub async fn rotate_form(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<RefForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/credentials", &msg)).into_response();
    }
    Redirect::to(&format!(
        "/ui/credentials?rotate={}",
        auth::enc_query(form.reference.trim())
    ))
    .into_response()
}

#[derive(Deserialize)]
pub struct RotateForm {
    pub csrf: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub value: String,
}

pub async fn rotate(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<RotateForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/credentials", &msg)).into_response();
    }
    match api::call(
        &app,
        Call::RotateCredential(form.reference.trim()),
        Some(json!({"value": form.value})),
    )
    .await
    {
        Ok(_) => {
            Redirect::to(&auth::flash_ok("/ui/credentials", "Credential replaced.")).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err("/ui/credentials", &e)).into_response(),
    }
}

pub async fn delete(
    State(app): State<App>,
    headers: HeaderMap,
    Form(form): Form<RefForm>,
) -> Response {
    let Some(session) = auth::session_from(&app, &headers) else {
        return Redirect::to("/").into_response();
    };
    if let Err((_, msg)) = auth::require_mutation(&headers, &session, &form.csrf) {
        return Redirect::to(&auth::flash_err("/ui/credentials", &msg)).into_response();
    }
    match api::call(&app, Call::DeleteCredential(form.reference.trim()), None).await {
        Ok(_) => {
            Redirect::to(&auth::flash_ok("/ui/credentials", "Credential removed.")).into_response()
        }
        Err(e) => Redirect::to(&auth::flash_err("/ui/credentials", &e)).into_response(),
    }
}
