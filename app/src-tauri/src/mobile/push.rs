//! Opt-in, single-phone Web Push. Only generic status counts leave the Mac.
use super::{Mobile, ResultJson, Session};
use axum::{extract::State, http::StatusCode, Extension, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};
use tauri::{AppHandle, Manager};
use web_push_native::{
    jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair},
    WebPushBuilder,
};

#[derive(Deserialize, Serialize, Clone)]
pub(super) struct Subscription {
    private_key: Vec<u8>,
    pub client: Option<Value>,
    #[serde(default)]
    badge: bool,
    #[serde(default)]
    english: bool,
}

fn builder(client: &Value) -> Option<WebPushBuilder> {
    // Never forward a request to an arbitrary address supplied by a client.
    let raw = client["endpoint"].as_str()?;
    let url = reqwest::Url::parse(raw).ok()?;
    if raw.len() > 4096
        || url.scheme() != "https"
        || !url.host_str()?.ends_with(".push.apple.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || url.as_str() != raw
    {
        return None;
    }
    serde_json::from_value(json!({"endpoint":raw,"keys":client["keys"]})).ok()
}

async fn deliver(mobile: &Mobile, sub: &Subscription, payload: Value) -> Result<(), StatusCode> {
    let client = sub.client.as_ref().ok_or(StatusCode::CONFLICT)?;
    let key = ES256KeyPair::from_bytes(&sub.private_key)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let request = builder(client)
        .ok_or(StatusCode::BAD_REQUEST)?
        .with_valid_duration(Duration::from_secs(300))
        .with_vapid(&key, "https://github.com/kazdock/agent-baton")
        .build(payload.to_string())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let (parts, body) = request.into_parts();
    let http = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let status = http
        .post(parts.uri.to_string())
        .headers(parts.headers)
        .body(body)
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?
        .status();
    if matches!(status.as_u16(), 404 | 410) {
        let _guard = mobile.runtime.lock().await;
        if let Some(mut config) = mobile.config() {
            if config.push.as_ref().and_then(|s| s.client.as_ref()) == Some(client) {
                config.push = None;
                let _ = mobile.save(&config);
                mobile.changed.notify_one();
            }
        }
        return Err(StatusCode::GONE);
    }
    if !status.is_success() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok(())
}

pub(super) async fn handle(
    State(app): State<AppHandle>,
    Extension(session): Extension<Session>,
    Json(data): Json<Value>,
) -> ResultJson {
    let mobile = app.state::<Mobile>();
    let guard = mobile.runtime.lock().await;
    let mut config = mobile
        .config()
        .filter(|c| c.session == session.0 && c.valid_session())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let mut public_key = None;
    match data["action"].as_str() {
        Some("status") => {}
        Some("test") => {
            let sub = config.push.as_ref().ok_or(StatusCode::CONFLICT)?;
            drop(guard);
            let _permit = mobile.permit().await?;
            let message = if data["language"] == "en" {
                "Notifications are working."
            } else {
                "通知を受け取れます。"
            };
            deliver(&mobile, sub, json!({"message":message})).await?;
        }
        Some(action @ ("prepare" | "enable" | "disable" | "badge")) => {
            if action == "disable" {
                config.push = None;
            } else {
                let sub = config.push.get_or_insert_with(|| Subscription {
                    private_key: ES256KeyPair::generate().to_bytes(),
                    client: None,
                    badge: false,
                    english: false,
                });
                let pair = ES256KeyPair::from_bytes(&sub.private_key)
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
                public_key = Some(pair.public_key().public_key().to_bytes_uncompressed());
                if matches!(action, "enable" | "badge") {
                    sub.english = data["language"] == "en";
                    sub.badge = data["badge"] == true;
                }
                if action == "enable" {
                    let value = &data["subscription"];
                    builder(value).ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
                    sub.client = Some(json!({"endpoint":value["endpoint"],"keys":value["keys"]}));
                }
            }
            mobile
                .save(&config)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            mobile.changed.notify_one();
        }
        _ => return Err(StatusCode::BAD_REQUEST),
    }
    Ok(Json(
        json!({"enabled":config.push.as_ref().is_some_and(|s|s.client.is_some()),"publicKey":public_key}),
    ))
}

#[derive(Clone, Copy, PartialEq)]
enum Activity {
    Running,
    Waiting,
    Done,
    Other,
}
#[derive(Clone, Copy)]
struct Progress {
    status: Activity,
    request: i64,
}
type States = HashMap<(String, String), Progress>;

fn states(board: &Value, previous: Option<&States>) -> States {
    let mut current = States::new();
    for (provider, col) in board.as_object().into_iter().flatten() {
        // An unavailable column isn't evidence that its conversations ended.
        // Keep observed activity until that provider returns a complete list.
        if !col["error"].is_null() || col["archiveUnknown"] == true {
            if let Some(previous) = previous {
                for (key, progress) in previous {
                    if key.0 == *provider {
                        current.insert(key.clone(), *progress);
                    }
                }
            }
            continue;
        }
        let Some(sessions) = col["sessions"].as_array() else {
            continue;
        };
        for s in sessions {
            let Some(id) = s["id"].as_str() else { continue };
            let status = match s["status"].as_str() {
                Some("waiting_for_approval" | "waiting_for_user") => Activity::Waiting,
                Some("running")
                    if s["liveQuestion"] == true && s["lastTurn"] == "waiting_for_user" =>
                {
                    Activity::Waiting
                }
                Some("running" | "cancelling") => Activity::Running,
                Some("idle") => Activity::Done,
                Some("error" | "stopped") => Activity::Other,
                _ => match s["lastTurn"].as_str() {
                    Some("waiting_for_user") => Activity::Waiting,
                    Some("completed") => Activity::Done,
                    Some("unfinished") => Activity::Running,
                    _ => Activity::Other,
                },
            };
            current.insert(
                (provider.clone(), id.to_owned()),
                Progress {
                    status,
                    request: s["requestAtMs"].as_i64().unwrap_or(0),
                },
            );
        }
    }
    current
}

fn changes(before: &States, current: &States, since: i64, english: bool) -> Option<Value> {
    let mut done = 0;
    let mut waiting = 0;
    let mut badge = 0;
    for (id, now) in current {
        let was = before.get(id);
        let new_request = now.request > since && was.is_none_or(|s| s.request < now.request);
        if now.status == Activity::Waiting {
            badge += 1;
            if new_request || was.is_some_and(|s| s.status != Activity::Waiting) {
                waiting += 1;
            }
        } else if now.status == Activity::Done
            && (new_request || was.is_some_and(|s| s.status == Activity::Running))
        {
            done += 1;
        }
    }
    let mut parts = Vec::new();
    if waiting > 0 {
        parts.push(if english {
            format!("Awaiting approval or reply: {waiting}")
        } else {
            format!("承認・返答待ち {waiting} 件")
        });
    }
    if done > 0 {
        parts.push(if english {
            format!("Completed: {done}")
        } else {
            format!("作業完了 {done} 件")
        });
    }
    (!parts.is_empty()).then(|| json!({"message":parts.join("  /  "),"badge":badge}))
}

// No periodic requests when disabled. A new subscription starts with a silent baseline.
pub(super) async fn monitor(app: &AppHandle) {
    let mobile = app.state::<Mobile>();
    loop {
        let Some(subscription) = mobile
            .config()
            .filter(|c| c.valid_session())
            .and_then(|c| c.push)
            .filter(|s| s.client.is_some())
        else {
            mobile.changed.notified().await;
            continue;
        };
        let mut last = None;
        let mut since = 0;
        loop {
            let read_at = super::settings::now() as i64 * 1000;
            if let Ok(board) = super::snapshot(app.clone(), true).await {
                let current = states(&board, last.as_ref());
                if let Some(mut payload) = last
                    .as_ref()
                    .and_then(|before| changes(before, &current, since, subscription.english))
                {
                    if !mobile.config().is_some_and(|c| {
                        c.valid_session() && c.push.is_some_and(|p| p.client == subscription.client)
                    }) {
                        break;
                    }
                    if !subscription.badge {
                        payload["badge"] = Value::Null;
                    }
                    let _ = deliver(&mobile, &subscription, payload).await;
                }
                last = Some(current);
                since = read_at;
            }
            tokio::select! {
                _=mobile.changed.notified()=>break,
                _=tokio::time::sleep(Duration::from_secs(40))=>if mobile.config().is_none_or(|c|!c.valid_session()){break;},
            }
        }
    }
}
