// Keep the console window out of release builds on Windows; harmless on macOS.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::oneshot,
    time::timeout,
};

use tauri::ipc::Channel;
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_global_shortcut::ShortcutState;

/// Use the system interpreter because Finder-launched apps have a minimal PATH.
const PYTHON: &str = "/usr/bin/python3";

// Keep compiled modules across idle worker restarts, but never in the signed
// bundle or across app versions. Only the inventory host populates this cache.
static PYTHON_CACHE: LazyLock<Mutex<Option<tempfile::TempDir>>> = LazyLock::new(|| {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    Mutex::new(builder.prefix("agent-baton-python-").tempdir().ok())
});

// Calling the macOS Python stub without developer tools can trigger an
// installation dialog before the first window appears. Check once per launch.
static PYTHON_READY: LazyLock<bool> = LazyLock::new(|| {
    let Ok(output) = std::process::Command::new("/usr/bin/xcode-select").arg("-p").output() else {
        return false;
    };
    let selected = String::from_utf8_lossy(&output.stdout);
    let root = std::path::Path::new(selected.trim());
    output.status.success() && root.is_absolute() && root.is_dir()
        && ["usr/bin/python3", "Toolchains/XcodeDefault.xctoolchain/usr/bin/python3"]
            .iter().any(|path| root.join(path).is_file())
        && std::path::Path::new(PYTHON).is_file()
});

#[tauri::command]
fn python_ready() -> bool {
    *PYTHON_READY
}

fn backend_command() -> Command {
    let mut command = Command::new(if python_ready() { PYTHON } else { "/usr/bin/false" });
    if let Some(dir) = PYTHON_CACHE.lock().unwrap().as_ref() {
        command.env("PYTHONPYCACHEPREFIX", dir.path());
    } else {
        command.arg("-B");
    }
    command.env("BATON_DIAGNOSTIC_ERRORS", "1").env_remove("TYPESAFE_API_KEY").env_remove("OPENAI_API_KEY");
    command
}

#[tauri::command]
async fn diagnose_harnesses(app: AppHandle, language: Option<String>) -> Result<serde_json::Value, String> {
    let script = app
        .path()
        .resolve("backend/cli.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let output = timeout(
        Duration::from_secs(25),
        backend_command()
            .arg("-B")
            .arg(script)
            .env("BATON_LANGUAGE", language.as_deref().unwrap_or("ja"))
            .args(["doctor", "--json"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "連携診断がタイムアウトしました。")?
    .map_err(|e| e.to_string())?;
    // Exit 1 still carries the complete matrix, including failed adapters.
    serde_json::from_slice(&output.stdout).map_err(|_| "診断結果を取得できません。".into())
}

#[tauri::command]
async fn adapter_skill(app: AppHandle, install: bool) -> Result<serde_json::Value, String> {
    let script = app
        .path()
        .resolve("backend/cli.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut cmd = backend_command();
    cmd.arg("-B")
        .arg(script)
        .args(["adapter", "install-skill", "--json"]);
    if !install {
        cmd.arg("--status");
    }
    let output = timeout(Duration::from_secs(10), cmd.kill_on_drop(true).output())
        .await
        .map_err(|_| "Skill の確認がタイムアウトしました。")?
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|_| "Skill の登録状態を取得できません。")?;
    if !output.status.success() {
        return Err(value["error"]
            .as_str()
            .unwrap_or("Skill の登録に失敗しました。")
            .into());
    }
    Ok(value)
}

fn diagnostic_message(error: &str) -> Option<String> {
    let payload: serde_json::Value = serde_json::from_str(error).ok()?;
    payload["diagnostic"].as_str()?;
    Some(payload["message"].as_str()?.to_owned())
}

mod api_key;
mod permissions;
mod providers;
mod shortcuts;

mod inventory;
mod mobile;
use inventory::InventoryService;

#[tauri::command]
async fn archive_session(app: AppHandle, id: String, provider: String) -> Result<String, String> {
    let script = app
        .path()
        .resolve("backend/session_inventory.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command.arg("-B").arg(script);
    command.args(["--provider", &provider, "--archive-external"]);
    command.arg(&id);
    let output = timeout(Duration::from_secs(20), command.kill_on_drop(true).output())
        .await
        .map_err(|_| "操作がタイムアウトしました。アーカイブ状態を再確認してください。")?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    let response: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
    let result = if response["status"] == "alreadyArchived" {
        "alreadyArchived"
    } else {
        "archived"
    };
    if providers::reconciles_archives(&provider) {
        app.state::<InventoryService>()
            .record_archive(&provider, id);
    }
    Ok(result.to_owned())
}

#[tauri::command]
async fn baton_history(
    app: AppHandle,
    pair: String,
    summarize: Option<bool>,
    refresh_since: Option<u64>,
    job_key: Option<String>,
    language: Option<String>,
) -> Result<serde_json::Value, String> {
    let script = app
        .path()
        .resolve("backend/baton.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command.env("BATON_LANGUAGE", language.as_deref().unwrap_or("ja"));
    let operation = if summarize.unwrap_or(false) {
        let key = api_key::Api::History.resolve().await?
            .ok_or("設定で OpenAI API キーを登録してください。")?;
        command.env("OPENAI_API_KEY", key);
        "board-summary"
    } else {
        "board-history"
    };
    command.arg("-B").arg(script).args([
        operation,
        "--refresh-since",
        &refresh_since.unwrap_or(0).to_string(),
    ]);
    if let Some(key) = job_key {
        command.args(["--job-key", &key]);
    }
    command.args(["--", &pair]);
    let action = if summarize.unwrap_or(false) {
        "転送履歴の要約"
    } else {
        "転送履歴の取得"
    };
    read_history(command, Duration::from_secs(100), action).await
}

#[tauri::command]
async fn open_session(
    app: AppHandle,
    provider: String,
    id: String,
    title: String,
) -> Result<bool, String> {
    let script = app
        .path()
        .resolve("backend/baton.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command
        .arg("-B")
        .arg(script)
        .args(["board-open", "--", &provider, &id, &title])
        .kill_on_drop(true);
    // The backend bounds Launch Services (15s) and the AX helper (65s) separately.
    let output = timeout(Duration::from_secs(90), command.output())
        .await
        .map_err(|_| "会話を開く操作がタイムアウトしました。")?
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        serde_json::from_slice::<serde_json::Value>(&output.stdout)
            .ok()
            .and_then(|value| value["verified"].as_bool())
            .ok_or_else(|| "会話を開いた結果を取得できません。".to_string())
    } else {
        let reason = String::from_utf8_lossy(&output.stderr);
        Err(if reason.trim().is_empty() {
            "デスクトップ操作に失敗しました。".into()
        } else {
            reason.trim().into()
        })
    }
}

#[tauri::command]
async fn copy_text(text: String, fallback_status: Option<String>) -> Result<(), String> {
    let result = write_clipboard(text).await;
    if let Some(status) = fallback_status {
        let message = match (result.is_ok(), status.as_str()) {
            (false, _) => "コピーできませんでした。Baton の下書きから再試行してください。",
            (true, "入力欄を使用中") => "本文をコピーしました。入力中の文章を確認してください。",
            (true, "貼り付け未確認") => "本文をコピーしました。未入力の場合のみ ⌘V してください。",
            (true, _) => "本文をコピーしました。送信先を確認して ⌘V してください。",
        };
        tauri::async_runtime::spawn(notify_shortcut_error("新規会話への転送", message));
    }
    result
}

async fn write_clipboard(text: String) -> Result<(), String> {
    let mut child = Command::new("/usr/bin/pbcopy")
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = child
        .stdin
        .take()
        .ok_or("クリップボードを開けませんでした")?;
    input
        .write_all(text.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    drop(input);
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("コピーできませんでした".into())
    }
}

fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("無効な URL です。".into());
    }
    let after_scheme = trimmed
        .get(..8)
        .filter(|prefix| prefix.eq_ignore_ascii_case("https://"))
        .and_then(|_| trimmed.get(8..))
        .or_else(|| {
            trimmed
                .get(..7)
                .filter(|prefix| prefix.eq_ignore_ascii_case("http://"))
                .and_then(|_| trimmed.get(7..))
        })
        .ok_or_else(|| "http または https の URL のみ開けます。".to_owned())?;
    if after_scheme.is_empty() || after_scheme.starts_with(['/', '\\']) {
        return Err("無効な URL です。".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "無効な URL です。".to_owned())?;
    let Some(host) = parsed.host_str() else {
        return Err("無効な URL です。".into());
    };
    if host.is_empty() || host.starts_with('.') || host.contains("..") {
        return Err("無効な URL です。".into());
    }
    let mut encoded = String::with_capacity(parsed.as_str().len());
    for byte in parsed.as_str().bytes() {
        if matches!(byte, b'"' | b'<' | b'>' | b'`' | b'{' | b'}' | b'|' | b'\\' | b'^') {
            use std::fmt::Write;
            let _ = write!(&mut encoded, "%{byte:02X}");
        } else {
            encoded.push(byte as char);
        }
    }
    Ok(encoded)
}

#[tauri::command]
async fn open_external_url(url: String, background: bool) -> Result<(), String> {
    let target = validate_external_url(&url)?;
    let mut open = Command::new("/usr/bin/open");
    if background {
        open.arg("-g");
    }
    open.arg("-u").arg(target).kill_on_drop(true);
    let output = timeout(Duration::from_secs(10), open.output())
        .await
        .map_err(|_| "ブラウザの起動がタイムアウトしました。")?
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let reason = String::from_utf8_lossy(&output.stderr);
        Err(if reason.trim().is_empty() {
            "デフォルトブラウザで開けませんでした。".into()
        } else {
            reason.trim().into()
        })
    }
}

#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    if path.is_empty() || path.contains('\0') || !path.starts_with('/') || path.starts_with("//") {
        return Err("ローカルの絶対パスのみ表示できます。".into());
    }
    std::fs::symlink_metadata(&path)
        .map_err(|_| "対象がディスク上に見つかりません。".to_owned())?;
    let mut open = Command::new("/usr/bin/open");
    open.arg("-R").arg(&path).kill_on_drop(true);
    let output = timeout(Duration::from_secs(10), open.output())
        .await
        .map_err(|_| "Finder の表示がタイムアウトしました。")?
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let reason = String::from_utf8_lossy(&output.stderr);
        Err(if reason.trim().is_empty() {
            "Finder で表示できませんでした。".into()
        } else {
            reason.trim().into()
        })
    }
}

async fn read_history(
    mut command: Command,
    limit: Duration,
    action: &str,
) -> Result<serde_json::Value, String> {
    // Dropping output() on timeout also terminates the Python process.
    let output = timeout(limit, command.kill_on_drop(true).output())
        .await
        .map_err(|_| format!("{action}がタイムアウトしました（{}秒）。", limit.as_secs()))?
        .map_err(|e| format!("Python を実行できません: {e}"))?;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        return Err(if reason.trim().is_empty() {
            format!("{action}に失敗しました。")
        } else {
            reason.trim().to_owned()
        });
    }
    serde_json::from_slice(&output.stdout).map_err(|_| format!("{action}の結果を読み取れません。"))
}

#[derive(Default)]
struct FormLoads(Mutex<HashMap<String, Option<oneshot::Sender<()>>>>);

#[derive(Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum FormLoadUpdate {
    Started,
    Primary { form: serde_json::Value },
}

#[tauri::command]
fn cancel_transfer_form(loads: tauri::State<'_, FormLoads>, request_id: String) {
    if let Ok(mut active) = loads.0.lock() {
        if let Some(cancel) = active.get_mut(&request_id).and_then(Option::take) {
            let _ = cancel.send(());
        }
    }
}

#[tauri::command]
async fn board_tendencies(
    app: AppHandle,
    loads: tauri::State<'_, FormLoads>,
    request_id: String,
    provider: String,
    id: String,
    on_update: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let script = app
        .path()
        .resolve("backend/tendencies.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let (cancel, canceled) = oneshot::channel();
    loads.0.lock().map_err(|e| e.to_string())?.insert(request_id.clone(), Some(cancel));
    let result = tokio::select! {
        biased;
        _ = canceled => Err("キャンセルしました".into()),
        result = async {
            let Some(key) = api_key::Api::Jev.resolve().await? else {
                return Ok(serde_json::Value::Null);
            };
            let mut command = backend_command();
            command.arg("-B").arg(script).arg("--stream").args([provider, id])
                .env("TYPESAFE_API_KEY", key);
            let progress = |data| { let _ = on_update.send(data); };
            read_progressive(&mut command, "対話の観測", Duration::from_secs(30), progress).await
        } => result,
    };
    loads.0.lock().map_err(|e| e.to_string())?.remove(&request_id);
    result
}

#[tauri::command]
async fn board_preview(
    state: tauri::State<'_, InventoryService>,
    loads: tauri::State<'_, FormLoads>,
    request_id: String,
    query: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if !matches!(query["operation"].as_str(), Some("session_preview" | "packet_preview")) {
        return Err("不明なプレビューです".into());
    }
    let (cancel, canceled) = oneshot::channel();
    loads.0.lock().map_err(|e| e.to_string())?.insert(request_id.clone(), Some(cancel));
    let result = tokio::select! {
        _ = canceled => Err("キャンセルしました".into()),
        result = state.lookup(query, |_| {}) => result.unwrap_or_else(|| Err("プレビューを取得できません".into())),
    };
    loads.0.lock().map_err(|e| e.to_string())?.remove(&request_id);
    result
}

#[tauri::command]
async fn load_transfer_form(
    app: AppHandle,
    loads: tauri::State<'_, FormLoads>,
    request_id: String,
    provider: String,
    id: String,
    confirmed: Vec<String>,
    listed: bool,
    on_update: Channel<FormLoadUpdate>,
) -> Result<serde_json::Value, String> {
    let script = app
        .path()
        .resolve("backend/baton.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command.arg("-B").arg(script).args([
        "form-current",
        &provider,
        "--stream-primary",
        "--board",
        "--id",
        &id,
    ]);
    if listed {
        command.arg("--listed");
    }
    for column in &confirmed {
        command.arg("--confirmed").arg(column);
    }
    let (cancel, canceled) = oneshot::channel();
    {
        let mut active = loads.0.lock().map_err(|e| e.to_string())?;
        if active.contains_key(&request_id) {
            return Err("転送フォームの読み込みが重複しています。".into());
        }
        active.insert(request_id.clone(), Some(cancel));
    }
    let _ = on_update.send(FormLoadUpdate::Started);
    let progress = |form| {
        let _ = on_update.send(FormLoadUpdate::Primary { form });
    };
    let state = app.state::<InventoryService>();
    let query = serde_json::json!({"operation":"form", "provider":provider, "session":id,
                                   "listed":listed, "confirmed":confirmed});
    let mut canceled = canceled;
    let warm = tokio::select! {
        biased;
        _ = &mut canceled => Some(Err("転送フォームの読み込みを中止しました。".into())),
        result = state.lookup(query, progress) => result,
    };
    let result = match warm {
        Some(result) => result,
        None => run_form_load(command, canceled, progress).await,
    };
    if let Ok(mut active) = loads.0.lock() {
        active.remove(&request_id);
    }
    result
}

async fn run_form_load(
    mut command: Command,
    canceled: oneshot::Receiver<()>,
    primary: impl FnMut(serde_json::Value),
) -> Result<serde_json::Value, String> {
    tokio::select! {
        biased;
        _ = canceled => Err("転送フォームの読み込みを中止しました。".into()),
        result = timeout(Duration::from_secs(180), read_progressive(&mut command, "宛先候補の取得", Duration::from_secs(180), primary)) => {
            result.map_err(|_| "宛先候補の取得がタイムアウトしました。")?
        }
    }
}

async fn read_progressive(
    command: &mut Command,
    action: &str,
    idle: Duration,
    mut primary: impl FnMut(serde_json::Value),
) -> Result<serde_json::Value, String> {
    #[cfg(unix)]
    command.process_group(0);
    let mut process = ProgressiveProcess(
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?,
    );
    let child = &mut process.0;
    let stdout = BufReader::new(child.stdout.take().ok_or("標準出力を読み取れません。")?);
    let mut stderr = child
        .stderr
        .take()
        .ok_or("標準エラー出力を読み取れません。")?;
    let errors = tauri::async_runtime::spawn(async move {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).await.map(|_| bytes)
    });
    let mut lines = stdout.lines();
    let mut final_output = None;
    let timed_out = |_| format!("{action}がタイムアウトしました。");
    while let Some(line) = timeout(idle, lines.next_line())
        .await
        .map_err(timed_out)?
        .map_err(|e| e.to_string())?
    {
        let form: serde_json::Value =
            serde_json::from_str(&line).map_err(|_| format!("{action}の結果を読み取れません。"))?;
        if form["progress"] == true {
            primary(form);
        } else {
            final_output = Some(form);
        }
    }
    let status = timeout(idle, child.wait())
        .await
        .map_err(timed_out)?
        .map_err(|e| e.to_string())?;
    let errors = timeout(idle, errors)
        .await
        .map_err(timed_out)?
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    if !status.success() {
        let reason = String::from_utf8_lossy(&errors);
        return Err(if reason.trim().is_empty() {
            format!("{action}に失敗しました。")
        } else {
            reason.trim().into()
        });
    }
    final_output.ok_or_else(|| format!("{action}の結果を読み取れません。"))
}

struct ProgressiveProcess(tokio::process::Child);

impl Drop for ProgressiveProcess {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.0.id() {
            // The accessibility helper shares this private process group.
            unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        }
    }
}

#[tauri::command]
async fn transfer_command(
    app: AppHandle,
    operation: String,
    target: String,
    id: Option<String>,
    input: Option<String>,
    window_revision: Option<u64>,
) -> Result<serde_json::Value, String> {
    let window_revision = window_revision.or_else(|| {
        app.state::<Mutex<WindowActions>>()
            .lock()
            .ok()
            .map(|state| state.revision)
    });
    let script = app
        .path()
        .resolve("backend/baton.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command.arg("-B").arg(script).arg(&operation);
    match operation.as_str() {
        "form-current" | "form-save" | "form-clear" | "form-paste" => {
            command.arg(target);
            if let Some(id) = id {
                command.arg("--id").arg(id);
            }
        }
        "restore" | "mark" | "copy" | "discard" | "rewind" | "confirm" | "delete-transfer" | "dismiss-diagnostic" => {
            command.args(["--", &target]);
        }
        "bind-slot" => {
            let session_id = id.ok_or("紐付け先のセッション ID がありません")?;
            let payload: serde_json::Value = serde_json::from_str(input.as_deref().unwrap_or("{}"))
                .map_err(|e| e.to_string())?;
            let member = payload
                .get("member")
                .and_then(|v| v.as_str())
                .ok_or("対象スロット ID がありません")?;
            if payload.get("confirm").and_then(|v| v.as_bool()) == Some(true) {
                command.arg("--confirm");
            }
            command.args(["--", &target, member, &session_id]);
        }
        _ => return Err("未対応の Baton 操作です".into()),
    }
    let desktop = matches!(operation.as_str(), "form-paste" | "restore");
    // The desktop helper activates the recipient. Keep the board visible behind it.
    let result = async {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        if let Some(mut pipe) = child.stdin.take() {
            pipe.write_all(input.as_deref().unwrap_or("").as_bytes())
                .await
                .map_err(|e| e.to_string())?;
        }
        let output = timeout(Duration::from_secs(180), child.wait_with_output())
            .await
            .map_err(|_| "Baton 操作がタイムアウトしました")?
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(if stderr.trim().is_empty() {
                format!(
                    "Baton の {} に失敗しました（{}）。",
                    operation, output.status
                )
            } else {
                stderr.trim().into()
            });
        }
        serde_json::from_slice::<serde_json::Value>(&output.stdout).map_err(|e| e.to_string())
    }
    .await;
    if desktop && result.as_ref().is_ok_and(|row| {
        row["newChatFallback"] == true && row["preserveClipboard"] == true
    }) {
        tauri::async_runtime::spawn(notify_shortcut_error(
            "新規会話への転送",
            "操作先が変わったためコピーせず中断しました。Baton の下書きから再試行できます。",
        ));
    }
    if desktop
        && result.as_ref().map_or(true, |row| {
            // Leave the recipient (or another app the user switched to) in front.
            row["newChatFallback"] != true && (row.get("body").is_some() || row.get("status").is_none())
        })
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let may_show = handle
                .state::<Mutex<WindowActions>>()
                .lock()
                .is_ok_and(|state| state.allows_recovery(window_revision));
            if may_show {
                show_main(&handle);
            }
        });
    }
    result
}

#[derive(Clone, PartialEq, Eq)]
struct ForegroundApp {
    provider: String,
    uses_desktop: bool,
    pid: i32,
}

fn foreground_app() -> Option<ForegroundApp> {
    #[cfg(target_os = "macos")]
    {
        let app = objc2_app_kit::NSWorkspace::sharedWorkspace().frontmostApplication()?;
        let id = app.bundleIdentifier()?;
        let bundle = id.to_string();
        let provider = providers::all().into_iter().find(|entry| {
            entry.capabilities.iter().any(|c| c == "foreground_session")
                && entry
                    .bundle_ids
                    .iter()
                    .any(|id| id.eq_ignore_ascii_case(&bundle))
        })?;
        Some(ForegroundApp {
            provider: provider.id,
            uses_desktop: provider.foreground_requires_accessibility,
            pid: app.processIdentifier(),
        })
    }
    #[cfg(not(target_os = "macos"))]
    None
}

#[derive(Clone, serde::Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
enum WindowAction {
    Permission,
    Hidden,
    Toggle,
    #[serde(rename = "local-pass")]
    LocalPass,
    Board {
        pending: bool,
        target: Option<serde_json::Value>,
        error: Option<String>,
        #[serde(rename = "openedAtMs")]
        opened_at_ms: u128,
    },
    Pass {
        provider: String,
        id: String,
    },
    #[serde(rename = "pass-pending")]
    PassPending,
    #[serde(rename = "pass-error")]
    PassError {
        provider: Option<String>,
        error: String,
    },
}

#[derive(Clone, serde::Serialize)]
struct WindowIntent {
    revision: u64,
    #[serde(flatten)]
    action: WindowAction,
}

#[derive(Default)]
struct WindowActions {
    revision: u64,
    lookup_generation: u64,
    opening: bool,
    latest: Option<WindowIntent>,
    pending_pass: Option<oneshot::Sender<()>>,
}

impl WindowActions {
    fn invalidate_lookups(&mut self) {
        self.lookup_generation += 1;
        self.pending_pass = None;
    }

    fn publish(&mut self, action: WindowAction) -> WindowIntent {
        self.invalidate_lookups();
        self.revision += 1;
        self.opening = false;
        let intent = WindowIntent {
            revision: self.revision,
            action,
        };
        self.latest = Some(intent.clone());
        intent
    }

    fn toggle_opening(&mut self) -> Option<u64> {
        self.invalidate_lookups();
        self.opening = !self.opening;
        self.opening.then_some(self.lookup_generation)
    }

    fn begin_pass(&mut self) -> (WindowIntent, u64, oneshot::Receiver<()>) {
        let intent = self.publish(WindowAction::PassPending);
        let (cancel, canceled) = oneshot::channel();
        self.pending_pass = Some(cancel);
        (intent, self.lookup_generation, canceled)
    }

    fn publish_at(&mut self, action: WindowAction, revision: Option<u64>) -> Option<WindowIntent> {
        if revision.is_some_and(|revision| self.revision != revision || self.opening) {
            return None;
        }
        Some(self.publish(action))
    }

    fn publish_leave(&mut self, revision: u64) -> Option<WindowIntent> {
        if self.revision != revision {
            return None;
        }
        if !self.opening {
            return Some(self.publish(WindowAction::Hidden));
        }
        // Keep the in-flight board lookup alive while still closing any open transfer form.
        self.revision += 1;
        let intent = WindowIntent {
            revision: self.revision,
            action: WindowAction::Hidden,
        };
        self.latest = Some(intent.clone());
        Some(intent)
    }

    fn allows_recovery(&self, revision: Option<u64>) -> bool {
        !self.opening && revision == Some(self.revision)
    }
}

#[tauri::command]
fn current_window_intent(state: tauri::State<'_, Mutex<WindowActions>>) -> Option<WindowIntent> {
    state.lock().ok()?.latest.clone()
}

fn publish_window_action(app: &AppHandle, action: WindowAction) {
    publish_window_action_at(app, action, None);
}

fn publish_window_action_at(app: &AppHandle, action: WindowAction, revision: Option<u64>) -> bool {
    let intent = app
        .state::<Mutex<WindowActions>>()
        .lock()
        .ok()
        .and_then(|mut state| state.publish_at(action, revision));
    if let Some(intent) = intent {
        let _ = app.emit("baton-window-intent", intent);
        true
    } else {
        false
    }
}

#[tauri::command]
fn open_local_pass(app: AppHandle) {
    publish_window_action(&app, WindowAction::LocalPass);
}

fn foreground_command(app: &AppHandle, source: ForegroundApp) -> Result<Command, String> {
    let script = app
        .path()
        .resolve("backend/baton.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut command = backend_command();
    command
        .arg("-B")
        .arg(script)
        .args(["board-focus", &source.provider, &source.pid.to_string()]);
    Ok(command)
}

async fn capture_focus(
    app: &AppHandle,
    source: ForegroundApp,
    session_only: bool,
    captured: impl FnOnce(),
) -> Result<serde_json::Value, String> {
    let provider = providers::lookup(&source.provider).ok_or("未登録のハーネスです。")?;
    let mut python = foreground_command(app, source.clone())?;
    if session_only {
        python.arg("--session-only");
    }
    let Some(mut operation) = provider.desktop_capture else {
        let output = python
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
        let focus = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        captured();
        return Ok(focus);
    };
    if session_only && operation == "board-current" {
        operation = "current".into();
    }
    let desktop = app
        .path()
        .resolve("backend/desktop", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let service = app.state::<InventoryService>();
    python
        .arg("--captured-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let matcher = if session_only && service.prepare_shortcut(app, &source.provider) {
        None
    } else {
        Some(python.spawn().map_err(|e| e.to_string())?)
    };
    let output = timeout(
        Duration::from_millis(2500),
        Command::new(desktop)
            .args([
                operation.as_str(),
                &source.provider,
                &source.pid.to_string(),
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "デスクトップ操作がタイムアウトしました。".to_owned())?
    .map_err(|e| e.to_string())?;
    if output.status.success() {
        captured();
    }
    let capture = serde_json::json!({
        "operation": operation, "status": output.status.code().unwrap_or(-1),
        "out": String::from_utf8_lossy(&output.stdout), "err": String::from_utf8_lossy(&output.stderr),
    });
    let mut matcher = match matcher {
        Some(matcher) => matcher,
        None => {
            let query = serde_json::json!({"operation":"focus", "provider":source.provider,
                                            "pid":source.pid, "capture":capture});
            if let Some(result) = service.lookup(query, |_| {}).await {
                return result;
            }
            python.spawn().map_err(|e| e.to_string())?
        }
    };
    let payload = serde_json::to_vec(&capture).map_err(|e| e.to_string())?;
    let mut input = matcher.stdin.take().ok_or("前面情報を照合できません。")?;
    let (write, output) = tokio::join!(
        async move { input.write_all(&payload).await },
        matcher.wait_with_output(),
    );
    let output = output.map_err(|e| e.to_string())?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() && !stderr.trim().is_empty() {
        return Err(stderr.trim().to_owned());
    }
    write.map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "前面情報の照合に失敗しました（{}）。",
            output.status
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

async fn resolve_pass_source(
    app: &AppHandle,
    source: ForegroundApp,
    generation: u64,
) -> Result<serde_json::Value, String> {
    timeout(
        Duration::from_secs(180),
        capture_focus(app, source.clone(), true, || {
            let handle = app.clone();
            let source = source.clone();
            // Let a fast match open straight into the editor. A slower match
            // still reveals the board once desktop capture is safely complete.
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let runner = handle.clone();
                let _ = runner.run_on_main_thread(move || {
                    if is_latest_lookup(&handle, generation) && foreground_app() == Some(source) {
                        show_main(&handle);
                    }
                });
            });
        }),
    )
    .await
    .map_err(|_| "送信元の確認がタイムアウトしました。")?
}

fn is_latest_lookup(app: &AppHandle, generation: u64) -> bool {
    app.state::<Mutex<WindowActions>>()
        .lock()
        .is_ok_and(|state| state.lookup_generation == generation)
}

fn show_board(
    app: &AppHandle,
    generation: u64,
    pending: bool,
    target: Option<serde_json::Value>,
    error: Option<String>,
) -> Option<(u64, u64)> {
    let state = app.state::<Mutex<WindowActions>>();
    let mut state = state.lock().ok()?;
    if state.lookup_generation != generation {
        return None;
    }
    let intent = state.publish(WindowAction::Board {
        pending,
        target,
        error,
        opened_at_ms: SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    });
    let lookup = state.lookup_generation;
    drop(state);
    let _ = app.emit("baton-window-intent", &intent);
    show_main(app);
    Some((intent.revision, lookup))
}

fn show_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Hiding the whole app hands focus back to the previous app on macOS.
fn hide_main(app: &AppHandle, revision: Option<u64>) -> Result<(), String> {
    if !publish_window_action_at(app, WindowAction::Hidden, revision) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    return app.hide().map_err(|e| e.to_string());
    #[cfg(not(target_os = "macos"))]
    app.get_webview_window("main")
        .ok_or("ウィンドウが見つかりません")?
        .hide()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn hide_board(app: AppHandle, revision: Option<u64>) -> Result<(), String> {
    hide_main(&app, revision)
}

#[tauri::command]
fn leave_board(app: AppHandle, revision: u64) {
    let intent = app
        .state::<Mutex<WindowActions>>()
        .lock()
        .ok()
        .and_then(|mut state| state.publish_leave(revision));
    if let Some(intent) = intent {
        let _ = app.emit("baton-window-intent", intent);
    }
}

fn toggle_main(app: &AppHandle) {
    if main_is_focused(app) {
        publish_window_action(app, WindowAction::Toggle);
        return;
    }
    let generation = app
        .state::<Mutex<WindowActions>>()
        .lock()
        .ok()
        .and_then(|mut state| state.toggle_opening());
    let Some(generation) = generation else {
        return;
    };
    let Some(source) = foreground_app().filter(|app| !app.uses_desktop || permissions::trusted())
    else {
        show_board(app, generation, false, None, None);
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (published, revision) = oneshot::channel();
        let handle = app.clone();
        let original = source.clone();
        let result = capture_focus(&app, source.clone(), false, move || {
            let main = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if foreground_app() == Some(original) {
                    if let Some(stamp) = show_board(&main, generation, true, None, None) {
                        let _ = published.send(stamp);
                    }
                }
            });
        });
        let target = timeout(Duration::from_secs(4), result)
            .await
            .unwrap_or_else(|_| Err("前面の会話の確認がタイムアウトしました。".into()));
        let revealed = revision.await.ok();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let error = target
                .as_ref()
                .err()
                .filter(|e| diagnostic_message(e).is_some())
                .cloned();
            let target = target.ok();
            if let Some((for_revision, lookup)) = revealed {
                let state = handle.state::<Mutex<WindowActions>>();
                let Ok(mut state) = state.lock() else { return };
                if state.lookup_generation != lookup || state.revision != for_revision {
                    return;
                }
                let Some(WindowIntent {
                    action:
                        WindowAction::Board {
                            pending,
                            target: cached_target,
                            error: cached_error,
                            ..
                        },
                    ..
                }) = &mut state.latest
                else {
                    return;
                };
                *pending = false;
                *cached_target = target.clone();
                *cached_error = error.clone();
                drop(state);
                let _ = handle.emit(
                    "baton-board-focus",
                    serde_json::json!({
                        "forRevision": for_revision, "target": target, "error": error,
                    }),
                );
            } else if foreground_app() == Some(source.clone()) {
                show_board(&handle, generation, false, target, error);
            } else if let Ok(mut state) = handle.state::<Mutex<WindowActions>>().lock() {
                if state.lookup_generation == generation {
                    state.opening = false;
                }
            }
        });
    });
}

fn own_app_is_frontmost() -> bool {
    #[cfg(target_os = "macos")]
    {
        objc2_app_kit::NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .is_some_and(|app| app.processIdentifier() == std::process::id() as i32)
    }
    #[cfg(not(target_os = "macos"))]
    false
}

fn finish_pass_action(
    provider: String,
    source_id: Result<String, String>,
    reveal: bool,
    in_app: bool,
) -> (WindowAction, Option<String>) {
    if !reveal && !in_app {
        let notification = source_id.err().map(|reason| {
            format!(
                "{} 一覧から送信元を選べます。",
                diagnostic_message(&reason).unwrap_or(reason)
            )
        });
        return (WindowAction::Hidden, notification);
    }
    let action = match source_id {
        Ok(id) => WindowAction::Pass { provider, id },
        Err(reason) => WindowAction::PassError {
            provider: Some(provider),
            error: if diagnostic_message(&reason).is_some() {
                reason
            } else {
                format!("{reason} 一覧から送信元を選べます。")
            },
        },
    };
    (action, None)
}

fn pass_main(app: &AppHandle) {
    let Some(source) = foreground_app() else {
        if main_is_focused(app) {
            if app
                .state::<Mutex<WindowActions>>()
                .lock()
                .is_ok_and(|state| state.pending_pass.is_none())
            {
                publish_window_action(app, WindowAction::LocalPass);
            }
        } else {
            publish_window_action(
                app,
                WindowAction::PassError {
                    provider: None,
                    error: "対象アプリを前面にするか、一覧から送信元を選んでください。".into(),
                },
            );
            show_main(app);
        }
        return;
    };
    let Ok((intent, generation, canceled)) = app
        .state::<Mutex<WindowActions>>()
        .lock()
        .map(|mut state| state.begin_pass())
    else {
        return;
    };
    let _ = app.emit("baton-window-intent", intent);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Capture the source while it still has focus, independently of the
        // form's save/paste queue in the webview.
        let focus = tokio::select! {
            biased;
            _ = canceled => return,
            focus = resolve_pass_source(&app, source.clone(), generation) => focus,
        };
        let source_id = focus.and_then(|row| {
            row.get("id")
                .and_then(|id| id.as_str())
                .map(str::to_owned)
                .ok_or("前面の会話 ID を読み取れませんでした。".into())
        });
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !is_latest_lookup(&handle, generation) {
                return;
            }
            let reveal = foreground_app() == Some(source.clone());
            let in_app = main_is_focused(&handle) || own_app_is_frontmost();
            let (action, notification) =
                finish_pass_action(source.provider, source_id, reveal, in_app);
            if let Some(message) = notification {
                tauri::async_runtime::spawn(async move {
                    notify_shortcut_error("送信元を確認できませんでした", &message).await;
                });
            }
            publish_window_action(&handle, action);
            if reveal {
                show_main(&handle);
            }
        });
    });
}

fn main_is_focused(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
}

async fn open_linked(app: &AppHandle, source: ForegroundApp) -> Result<(), String> {
    let script = app
        .path()
        .resolve("backend/session_inventory.py", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let archives = &app.state::<InventoryService>().archives;
    let mut expected_source = None;
    loop {
        let before = archives.ids();
        let mut command = backend_command();
        command
            .arg("-B")
            .arg(&script)
            .args([
                "--provider",
                &source.provider,
                "--linked-target",
                &source.pid.to_string(),
            ])
            .args(
                before
                    .iter()
                    .flat_map(|id| ["--confirmed-archive", id.as_str()]),
            );
        if let Some(id) = &expected_source {
            command.arg("--expected-source").arg(id);
        }
        let output = timeout(Duration::from_secs(15), command.kill_on_drop(true).output()).await;
        if foreground_app() != Some(source.clone()) {
            return Ok(());
        }
        let output = output
            .map_err(|_| "連携先の確認がタイムアウトしました。")?
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().into());
        }
        let result: Option<(String, (String, String, String))> =
            serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        let Some((source_id, (provider, id, title))) = result else {
            return Ok(());
        };
        if providers::reconciles_archives(&provider)
            && !before.contains(&format!("{provider}:{id}"))
            && archives.ids().contains(&format!("{provider}:{id}"))
        {
            expected_source = Some(source_id);
            continue;
        }
        return open_session(app.clone(), provider, id, title)
            .await
            .map(|_| ());
    }
}

fn switch_linked(app: &AppHandle) {
    let Some(source) = foreground_app() else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let lock = app.state::<tokio::sync::Mutex<()>>();
        let Ok(_guard) = lock.try_lock() else { return };
        if let Err(error) = open_linked(&app, source).await {
            let message = diagnostic_message(&error);
            if message.is_some() {
                let _ = app.emit("baton-operation-error", &error);
            }
            notify_shortcut_error(
                "連携先を開けませんでした",
                message.as_deref().unwrap_or(&error),
            )
            .await;
        }
    });
}

async fn notify_shortcut_error(_subtitle: &str, _message: &str) {
    #[cfg(target_os = "macos")]
    {
        objc2_app_kit::NSBeep();
        // Pass the message and subtitle as data.
        let _ = timeout(Duration::from_secs(3), Command::new("/usr/bin/osascript")
            .args(["-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"Agent Baton\" subtitle (item 2 of argv)", "-e", "end run", "--", _message, _subtitle])
            .kill_on_drop(true).output()).await;
    }
}

fn main() {
    tauri::Builder::default()
        .manage(InventoryService::default())
        .manage(FormLoads::default())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main(app)
        }))
        .manage(tokio::sync::Mutex::new(()))
        .manage(Mutex::new(WindowActions::default()))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let action = shortcuts::action(app, shortcut);
                    if matches!(action, Some(1 | 2))
                        && foreground_app().is_some_and(|app| app.uses_desktop)
                        && !permissions::trusted()
                    {
                        publish_window_action(app, WindowAction::Permission);
                        show_main(app);
                        return;
                    }
                    if action == Some(0) {
                        toggle_main(app);
                    } else if action == Some(1) {
                        pass_main(app);
                    } else if action == Some(2) {
                        switch_linked(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            if !python_ready() {
                return Ok(());
            }
            providers::initialize(
                app.path()
                    .resolve("backend/providers.py", BaseDirectory::Resource)?,
            );
            shortcuts::setup(app.handle());
            mobile::start(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Stay resident; ⌘Q quits.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Err(e) = hide_main(window.app_handle(), None) {
                    eprintln!("ウィンドウを隠せません: {e}");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            python_ready,
            permissions::desktop_permission,
            permissions::permission_settings,
            providers::adapter_settings,
            mobile::settings::mobile_settings,
            adapter_skill,
            diagnose_harnesses,
            inventory::session_inventory,
            archive_session,
            baton_history,
            api_key::api_key_status,
            api_key::set_ai_enabled,
            api_key::change_api_key,
            board_tendencies,
            load_transfer_form,
            cancel_transfer_form,
            board_preview,
            transfer_command,
            current_window_intent,
            open_local_pass,
            shortcuts::save_shortcuts,
            open_session,
            copy_text,
            open_external_url,
            reveal_in_finder,
            hide_board,
            leave_board,
            shortcuts::shortcut_settings
        ])
        .build(tauri::generate_context!())
        .expect("error while building Agent Baton")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<InventoryService>().shutdown();
                PYTHON_CACHE.lock().unwrap().take();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_main(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_in_flight_form_load_stops_after_publishing_the_primary_routes() {
        tauri::async_runtime::block_on(async {
            let (cancel, canceled) = oneshot::channel();
            let (primary, mut received) = tokio::sync::mpsc::unbounded_channel();
            let mut command = Command::new(PYTHON);
            command.args([
                "-c",
                "import json, os, time; print(json.dumps({'pid': os.getpid(), 'progress': True}), flush=True); time.sleep(60)",
            ]);
            let task = tauri::async_runtime::spawn(run_form_load(command, canceled, move |form| {
                let _ = primary.send(form);
            }));
            let form = timeout(Duration::from_secs(5), received.recv())
                .await
                .unwrap()
                .unwrap();
            cancel.send(()).unwrap();
            let result = timeout(Duration::from_secs(5), task)
                .await
                .unwrap()
                .unwrap();
            assert!(result.unwrap_err().contains("中止"));
            #[cfg(unix)]
            timeout(Duration::from_secs(5), async {
                let pid = form["pid"].as_i64().unwrap() as i32;
                while unsafe { libc::kill(pid, 0) } == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the canceled Python process was not reaped");
        });
    }

    #[test]
    fn history_reports_backend_errors() {
        tauri::async_runtime::block_on(async {
            let mut failed = Command::new(PYTHON);
            failed.args(["-c", "import sys; sys.exit('OpenAI 要約に失敗しました。')"]);
            let reason = read_history(failed, Duration::from_secs(5), "転送履歴の要約")
                .await
                .unwrap_err();
            assert_eq!(reason, "OpenAI 要約に失敗しました。");
        });
    }

    #[test]
    fn timed_out_history_process_is_terminated() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let pid_file = dir.path().join("pid");
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", r#"echo $$ > "$1"; exec /bin/sleep 3"#, "history"])
                .arg(&pid_file);
            let error = read_history(command, Duration::from_millis(500), "履歴")
                .await
                .unwrap_err();
            assert!(error.contains("タイムアウト"), "{error}");
            let pid = std::fs::read_to_string(pid_file)
                .unwrap()
                .trim()
                .parse::<i32>()
                .unwrap();
            let exited = timeout(Duration::from_secs(1), async {
                while unsafe { libc::kill(pid, 0) } == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            assert!(exited.is_ok(), "timed-out history process is still running");
        });
    }

    #[test]
    fn external_link_commands_reject_unsafe_targets_before_launching_open() {
        tauri::async_runtime::block_on(async {
            for unsafe_url in [
                "file:///Applications/Calculator.app",
                "javascript:alert(1)",
                "-a Calculator",
                "https://",
                "https:///etc/passwd",
                "https://\\etc\\passwd",
                "https://example.org:99999",
                "http://例え.jp:99999",
                "https://例え.jp:99999",
                "例え",
                "https://example.com/bad path",
            ] {
                assert!(
                    open_external_url(unsafe_url.into(), false).await.is_err(),
                    "accepted unsafe url: {unsafe_url}"
                );
            }
            for unsafe_path in ["relative/path.ts", "//evil.example/share/file.ts", "-R", "/nonexistent/agent-baton-missing-file"] {
                assert!(
                    reveal_in_finder(unsafe_path.into()).await.is_err(),
                    "accepted unsafe path: {unsafe_path}"
                );
            }
        });
    }
}
