//! Only the desktop IPC may start, re-pair, or disable the phone service.
use super::{push, Mobile};
use qrcode::{Color, QrCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use tokio::{
    process::{Child, Command},
    task::JoinHandle,
    time::timeout,
};

#[derive(Deserialize, Serialize)]
pub(super) struct Config {
    pub host: String,
    pub session: String,
    pub pin: String,
    pub expires: u64,
    #[serde(default)]
    pub keep_awake: bool,
    #[serde(default)]
    pub push: Option<push::Subscription>,
}

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

impl Config {
    pub fn valid_session(&self) -> bool {
        now() < self.expires.saturating_add(90 * 86400)
    }
}

#[derive(Default)]
pub(super) struct Runtime {
    listener: Option<JoinHandle<()>>,
    awake: Option<Child>,
    error: Option<String>,
}

fn hostname_ok(name: &str) -> bool {
    name.ends_with(".ts.net")
        && name.len() < 254
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
}

async fn hostname() -> Result<String, String> {
    let path = [
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ]
    .into_iter()
    .find(|p| Path::new(p).is_file())
    .ok_or("Mac に Tailscale をインストールしてください。")?;
    let output = timeout(
        Duration::from_secs(5),
        Command::new(path)
            .args(["status", "--json"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Tailscale が応答しません。")?
    .map_err(|_| "Tailscale を起動できません。")?;
    let status: Value = serde_json::from_slice(&output.stdout).unwrap_or_default();
    let host = status["Self"]["DNSName"]
        .as_str()
        .unwrap_or("")
        .trim_end_matches('.');
    if status["BackendState"] != "Running" || !hostname_ok(host) {
        return Err("Tailscale を接続し、MagicDNS の設定を確認してください。".into());
    }
    Ok(host.to_owned())
}

fn new_config(host: String, keep_awake: bool) -> Result<Config, String> {
    let mut secret = [0; 32];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    let pin = getrandom::u32().map_err(|e| e.to_string())? % 100_000_000;
    Ok(Config {
        host,
        keep_awake,
        session: secret.iter().map(|x| format!("{x:02x}")).collect(),
        pin: format!("{pin:08}"),
        expires: now() + 1800,
        push: None,
    })
}

fn qr_path(url: &str) -> Option<Value> {
    let code = QrCode::new(url).ok()?;
    let width = code.width();
    let mut path = String::new();
    for (i, color) in code.to_colors().iter().enumerate() {
        if *color == Color::Dark {
            path.push_str(&format!("M{} {}h1v1h-1z", i % width + 4, i / width + 4));
        }
    }
    Some(json!({"path":path,"size":width+8}))
}

impl Mobile {
    fn config_path(&self) -> PathBuf {
        self.dir.join("mobile.json")
    }
    pub(super) fn ticket(&self) -> PathBuf {
        self.dir.join("mobile-pair")
    }
    pub(super) fn config(&self) -> Option<Config> {
        let c: Config = serde_json::from_slice(&std::fs::read(self.config_path()).ok()?).ok()?;
        (hostname_ok(&c.host)
            && c.session.len() == 64
            && c.session.bytes().all(|b| b.is_ascii_hexdigit())
            && c.pin.len() == 8
            && c.pin.bytes().all(|b| b.is_ascii_digit()))
        .then_some(c)
    }

    // Atomic, owner-only, and compatible with existing Phase 1 pairings.
    pub(super) fn save(&self, config: &Config) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir)?;
        serde_json::to_writer(tmp.as_file_mut(), config)?;
        tmp.persist(self.config_path())?;
        Ok(())
    }

    pub(super) fn attempts(&self) -> Option<u8> {
        let bytes = std::fs::read(self.ticket()).ok()?;
        Some(bytes.first().copied().unwrap_or_default())
    }
}

impl Runtime {
    async fn apply(&mut self, app: &AppHandle, config: Option<&Config>) -> Result<(), String> {
        if config.is_none() {
            if let Some(task) = self.listener.take() {
                task.abort();
                let _ = task.await;
            }
        } else if self.listener.as_ref().is_none_or(|task| task.is_finished()) {
            let socket = tokio::net::TcpListener::bind("127.0.0.1:48763").await
                .map_err(|_| "モバイル用ポート 48763 を使用できません。ほかの Baton が起動していないか確認してください。")?;
            let app = app.clone();
            self.listener = Some(tokio::spawn(async move {
                let api = super::router(app.clone());
                tokio::select! {
                    _ = push::monitor(&app) => {},
                    _ = axum::serve(socket, api) => {},
                }
            }));
        }
        if config.is_some_and(|c| c.keep_awake) {
            if self
                .awake
                .as_mut()
                .is_none_or(|p| !matches!(p.try_wait(), Ok(None)))
            {
                self.awake = Some(
                    Command::new("/usr/bin/caffeinate")
                        .args(["-i", "-w", &std::process::id().to_string()])
                        .kill_on_drop(true)
                        .spawn()
                        .map_err(|_| "自動スリープを抑止できませんでした。")?,
                );
            }
        } else if let Some(mut child) = self.awake.take() {
            let _ = child.kill().await;
        }
        self.error = None;
        Ok(())
    }
}

#[tauri::command]
pub async fn mobile_settings(app: AppHandle, action: String) -> Result<Value, String> {
    let state = app.state::<Mobile>();
    let mut runtime = state.runtime.lock().await;
    let mut config = state.config();
    match action.as_str() {
        "enable" | "rotate" => {
            if action == "enable" && config.is_some() {
                return Err("すでに有効です。設定を開き直してください。".into());
            }
            let next = new_config(
                hostname().await?,
                config.as_ref().is_some_and(|c| c.keep_awake),
            )?;
            std::fs::create_dir_all(&state.dir).map_err(|e| e.to_string())?;
            let ticket = tempfile::NamedTempFile::new_in(&state.dir).map_err(|e| e.to_string())?;
            state.save(&next).map_err(|e| e.to_string())?;
            ticket.persist(state.ticket()).map_err(|e| e.to_string())?;
            config = Some(next);
        }
        "disable" => {
            if state.config_path().exists() {
                std::fs::remove_file(state.config_path()).map_err(|e| e.to_string())?;
            }
            let _ = std::fs::remove_file(state.ticket());
            config = None;
        }
        "awake" | "sleep" => {
            let c = config
                .as_mut()
                .ok_or("先にモバイル連携を有効にしてください。")?;
            c.keep_awake = action == "awake";
            state.save(c).map_err(|e| e.to_string())?;
        }
        "status" | "retry" => {}
        _ => return Err("不明な設定です。".into()),
    }
    if action != "status" {
        if let Err(error) = runtime.apply(&app, config.as_ref()).await {
            runtime.error = Some(error);
        }
        state.changed.notify_one();
    }
    let Some(c) = config else {
        return Ok(json!({"enabled":false}));
    };
    let attempts = state.attempts();
    let show = attempts.is_some_and(|n| n < 6) && now() <= c.expires;
    let url = format!("https://{}/", c.host);
    let running = runtime
        .listener
        .as_ref()
        .is_some_and(|task| !task.is_finished());
    Ok(json!({
        "enabled":true, "running":running, "error":runtime.error,
        "paired": attempts.is_none() && c.valid_session(),
        "pin": show.then_some(&c.pin), "expires":c.expires, "qr":show.then(||qr_path(&url)),
        "url":url, "keepAwake":c.keep_awake, "push":c.push.as_ref().is_some_and(|p|p.client.is_some())
    }))
}

pub(super) async fn boot(app: AppHandle) {
    let state = app.state::<Mobile>();
    let mut runtime = state.runtime.lock().await;
    if let Err(error) = runtime.apply(&app, state.config().as_ref()).await {
        eprintln!("Mobile API: {error}");
        runtime.error = Some(error);
    }
}
