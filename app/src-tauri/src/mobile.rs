//! Opt-in HTTPS frontend behind Tailscale Serve. Only the local proxy connects here.
mod push;
pub(crate) mod settings;

use crate::{backend_command, inventory};
use axum::{
    extract::{DefaultBodyLimit, Query, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tauri::{path::BaseDirectory, AppHandle, Manager};
use tokio::{
    io::AsyncWriteExt,
    sync::{Mutex, Notify, Semaphore},
    time::timeout,
};

struct Mobile {
    dir: PathBuf,
    runtime: Mutex<settings::Runtime>,
    board: Arc<Semaphore>,
    operations: Semaphore,
    changed: Notify,
}

#[derive(Clone)]
struct Session(String);
type ResultJson = Result<Json<Value>, StatusCode>;

pub fn start(app: AppHandle) {
    let Ok(base) = app.path().home_dir() else {
        return;
    };
    app.manage(Mobile {
        dir: base.join("Library/Application Support/Agent Baton"),
        runtime: Mutex::new(settings::Runtime::default()),
        board: Arc::new(Semaphore::new(1)),
        operations: Semaphore::new(3),
        changed: Notify::new(),
    });
    tauri::async_runtime::spawn(settings::boot(app));
}

fn router(app: AppHandle) -> Router {
    Router::new()
        .route("/api/pair", post(pair))
        .route("/api/board", get(board))
        .route("/api/routes", get(routes))
        .route("/api/preview", get(preview))
        .route("/api/transfers", post(transfer))
        .route("/api/pending", post(pending))
        .route("/api/receipts", post(receipts))
        .route("/api/packet", post(packet))
        .route("/api/history", post(history))
        .route("/api/push", post(push::handle))
        .fallback(get(asset))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app)
}

async fn guard(State(app): State<AppHandle>, mut request: Request, next: Next) -> Response {
    let server = app.state::<Mobile>();
    let Some(config) = server.config() else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let headers = request.headers();
    let origin = format!("https://{}", config.host);
    if headers.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(&config.host)
        || (request.method() == Method::POST || headers.contains_key(header::ORIGIN))
            && headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) != Some(&origin)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = request.uri().path();
    if path.starts_with("/api/") && path != "/api/pair" {
        let cookie = format!("__Host-baton={}", config.session);
        if !config.valid_session()
            || server.ticket().exists()
            || !headers
                .get(header::COOKIE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.split(';').any(|c| c.trim() == cookie))
        {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        request.extensions_mut().insert(Session(config.session));
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn pair(
    State(app): State<AppHandle>,
    Json(data): Json<Value>,
) -> Result<Response, StatusCode> {
    let server = app.state::<Mobile>();
    let _lock = server.runtime.lock().await;
    let config = server.config().ok_or(StatusCode::FORBIDDEN)?;
    let attempts = server.attempts().ok_or(StatusCode::GONE)?;
    if attempts >= 6 || settings::now() > config.expires {
        return Err(StatusCode::GONE);
    }
    if data["pin"] != config.pin {
        let mut tmp = tempfile::NamedTempFile::new_in(&server.dir)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        std::io::Write::write_all(tmp.as_file_mut(), &[attempts + 1])
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        tmp.persist(server.ticket())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        return Err(if attempts == 5 {
            StatusCode::GONE
        } else {
            StatusCode::FORBIDDEN
        });
    }
    std::fs::remove_file(server.ticket()).map_err(|_| StatusCode::GONE)?;
    let cookie = format!(
        "__Host-baton={}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=7776000",
        config.session
    );
    Ok(([(header::SET_COOKIE, cookie)], Json(json!({"paired":true}))).into_response())
}

async fn asset(State(app): State<AppHandle>, request: Request) -> Response {
    let path = request.uri().path();
    let name = match path {
        "/" => {
            return axum::response::Html(include_str!("../../src/mobile/index.html"))
                .into_response()
        }
        "/icon.png" => {
            return (
                [(header::CONTENT_TYPE, "image/png")],
                include_bytes!("../icons/icon.png").as_slice(),
            )
                .into_response()
        }
        "/sw.js" => {
            return (
                [(header::CONTENT_TYPE, "text/javascript")],
                include_str!("../../src/mobile/sw.js"),
            )
                .into_response()
        }
        "/manifest.webmanifest" => {
            return (
                [(header::CONTENT_TYPE, "application/manifest+json")],
                include_str!("../../src/mobile/manifest.webmanifest"),
            )
                .into_response()
        }
        "/mobile.js" | "/mobile.css" => &path[1..],
        _ if path
            .strip_prefix("/chunks/")
            .and_then(|s| s.strip_suffix(".js"))
            .is_some_and(|hash| {
                !hash.is_empty()
                    && hash
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            }) =>
        {
            &path[1..]
        }
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    let Some(file) = app.asset_resolver().get(format!("mobile/{name}")) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = match name {
        "mobile.css" => "text/css",
        _ if name.ends_with(".js") => "text/javascript",
        _ => file.mime_type(),
    };
    ([(header::CONTENT_TYPE, mime)], file.bytes().to_vec()).into_response()
}

// A dropped HTTP request must never leave unread replies on the shared worker.
async fn snapshot(app: AppHandle, background: bool) -> Result<Value, StatusCode> {
    let board = app.state::<Mobile>().board.clone();
    let permit = if background {
        board
            .try_acquire_owned()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    } else {
        timeout(Duration::from_secs(15), board.acquire_owned())
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    };
    tokio::spawn(async move {
        let _permit = permit;
        inventory::mobile_snapshot(&app).await
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}

fn session_fields(row: &mut Value, provider: &str) {
    let Some(fields) = row.as_object_mut() else {
        return;
    };
    for key in ["folders", "repositories"] {
        if let Some(values) = fields.get_mut(key).and_then(Value::as_array_mut) {
            for value in values {
                let s = value.as_str().unwrap_or("").trim_end_matches('/');
                *value = json!(s.rsplit('/').next().unwrap_or_default());
            }
        }
    }
    if let Some(sides) = fields.get_mut("sideSessions").and_then(Value::as_array_mut) {
        sides.iter_mut().for_each(|s| session_fields(s, provider));
    }
    fields.retain(|k, _| {
        matches!(
            k.as_str(),
            "id" | "title"
                | "status"
                | "updatedAtMs"
                | "requestAtMs"
                | "projectName"
                | "pinned"
                | "lastTurn"
                | "snapshot"
                | "liveQuestion"
                | "sideSessions"
                | "subagentActivityAtMs"
                | "folders"
                | "repositories"
                | "finishedAtMs"
        ) || (provider == "Antigravity" && matches!(k.as_str(), "installationId" | "projectId"))
            || (provider == "Claude" && k == "bridgeSessionId")
    });
}

async fn board(State(app): State<AppHandle>) -> ResultJson {
    let mut value = snapshot(app, false).await?;
    if let Some(columns) = value.as_object_mut() {
        for (name, column) in columns.iter_mut() {
            if name == "baton" {
                continue;
            }
            if let Some(items) = column.get_mut("sessions").and_then(Value::as_array_mut) {
                items.iter_mut().for_each(|s| session_fields(s, name));
            }
            if let Some(fields) = column.as_object_mut() {
                fields.retain(|k, _| matches!(k.as_str(), "sessions" | "error" | "archiveUnknown"));
                if fields.get("error").is_some_and(|e| !e.is_null())
                    || fields.remove("archiveUnknown") == Some(json!(true))
                {
                    fields.insert("error".into(), json!("一覧を取得できませんでした。"));
                }
            }
        }
        let baton = columns.entry("baton").or_insert_with(|| json!({}));
        if let Some(fields) = baton.as_object_mut() {
            fields.retain(|k, _| matches!(k.as_str(), "groups" | "error" | "readAt"));
            let mut rows = json!(crate::providers::all());
            for row in rows.as_array_mut().unwrap() {
                row.as_object_mut().unwrap().retain(|k, _| {
                    matches!(
                        k.as_str(),
                        "id" | "name" | "state" | "color" | "capabilities" | "reconcileArchives"
                    )
                });
            }
            fields.insert("adapters".into(), rows);
        }
    }
    Ok(Json(value))
}

async fn routes(State(app): State<AppHandle>, Query(data): Query<Value>) -> ResultJson {
    run(app, "routes", data).await
}
async fn preview(State(app): State<AppHandle>, Query(data): Query<Value>) -> ResultJson {
    run(app, "preview", data).await
}
async fn transfer(State(app): State<AppHandle>, Json(data): Json<Value>) -> ResultJson {
    run(app, "transfer", data).await
}
async fn pending(State(app): State<AppHandle>, Json(data): Json<Value>) -> ResultJson {
    run(app, "pending", data).await
}
async fn receipts(State(app): State<AppHandle>, Json(data): Json<Value>) -> ResultJson {
    run(app, "receipts", data).await
}
async fn packet(State(app): State<AppHandle>, Json(data): Json<Value>) -> ResultJson {
    run(app, "packet", data).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    pair: String,
    job_key: Option<String>,
    language: Option<String>,
    refresh_since: Option<u64>,
}

async fn history(State(app): State<AppHandle>, Json(data): Json<History>) -> ResultJson {
    let state = app.state::<Mobile>();
    let _permit = state.permit().await?;
    if data.pair.is_empty()
        || data.pair.len() > 256
        || data
            .job_key
            .as_ref()
            .is_some_and(|k| k.is_empty() || k.starts_with('-') || k.len() > 512)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let summarize = data.job_key.is_some();
    match crate::baton_history(
        app.clone(),
        data.pair,
        Some(summarize),
        data.refresh_since,
        data.job_key,
        data.language,
    )
    .await
    {
        Ok(value) => Ok(Json(value)),
        Err(_) if summarize => Ok(Json(
            json!({"error":"要約できませんでした。Mac の API キーと接続を確認してください。"}),
        )),
        Err(_) => Ok(Json(json!({"error":"履歴を取得できませんでした。"}))),
    }
}

impl Mobile {
    async fn permit(&self) -> Result<tokio::sync::SemaphorePermit<'_>, StatusCode> {
        timeout(Duration::from_secs(12), self.operations.acquire())
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
    }
}

async fn run(app: AppHandle, operation: &str, data: Value) -> ResultJson {
    let state = app.state::<Mobile>();
    let _permit = state.permit().await?;
    let script = app
        .path()
        .resolve("backend/mobile.py", BaseDirectory::Resource)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let output = timeout(Duration::from_secs(30), async {
        let mut child = backend_command()
            .arg("-B")
            .arg(script)
            .arg(operation)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(data.to_string().as_bytes())
            .await?;
        child.wait_with_output().await
    })
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if !output.status.success() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    serde_json::from_slice(&output.stdout)
        .map(Json)
        .map_err(|_| StatusCode::BAD_GATEWAY)
}
