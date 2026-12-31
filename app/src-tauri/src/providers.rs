// Python owns discovery and preferences. Publish one snapshot to shortcuts and the webview.
use std::sync::{LazyLock, RwLock};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub desktop_capture: Option<String>,
    pub bundle_ids: Vec<String>,
    #[serde(default)]
    pub foreground_requires_accessibility: bool,
    #[serde(default)]
    pub reconcile_archives: bool,
    #[serde(default)]
    pub state: String,
    pub capabilities: Vec<String>,
    #[serde(flatten)]
    details: serde_json::Map<String, serde_json::Value>,
}

static REGISTRY: LazyLock<RwLock<Vec<Provider>>> = LazyLock::new(|| RwLock::new(Vec::new()));

pub fn initialize(script: std::path::PathBuf) {
    if let Ok(output) = std::process::Command::new(crate::PYTHON)
        .env_remove("OPENAI_API_KEY")
        .env_remove("TYPESAFE_API_KEY")
        .arg("-B")
        .arg(script)
        .output()
    {
        if let Ok(rows) = serde_json::from_slice(&output.stdout) {
            *REGISTRY.write().unwrap() = rows;
        }
    }
}

pub fn all() -> Vec<Provider> {
    REGISTRY
        .read()
        .unwrap()
        .iter()
        .filter(|p| p.state != "disabled")
        .cloned()
        .collect()
}

pub fn lookup(id: &str) -> Option<Provider> {
    all().into_iter().find(|entry| entry.id == id)
}

pub fn reconciles_archives(id: &str) -> bool {
    lookup(id).is_some_and(|entry| entry.reconcile_archives)
}

#[tauri::command]
pub async fn adapter_settings(
    app: AppHandle,
    rows: Option<serde_json::Value>,
    scan: bool,
) -> Result<Vec<Provider>, String> {
    if !scan
        && rows.is_none()
        && REGISTRY
            .read()
            .unwrap()
            .first()
            .is_some_and(|p| !p.state.is_empty())
    {
        return Ok(REGISTRY.read().unwrap().clone());
    }
    let service = app.state::<crate::InventoryService>();
    let _guard = service.restart().await;
    let script = app
        .path()
        .resolve("backend/providers.py", tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let mut cmd = crate::backend_command();
    cmd.arg("-B")
        .arg(script)
        .stdout(std::process::Stdio::piped());
    if scan && rows.is_none() {
        cmd.arg("--rescan");
    }
    if rows.is_some() {
        cmd.arg("--save").stdin(std::process::Stdio::piped());
    }
    let mut child = cmd.kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    if let Some(data) = rows {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(data.to_string().as_bytes())
            .await
            .map_err(|e| e.to_string())?;
    }
    let output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("設定を反映できません。再スキャンしてください。".into());
    }
    let next: Vec<Provider> = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
    *REGISTRY.write().unwrap() = next.clone();
    if let Ok(mut actions) = app.state::<std::sync::Mutex<crate::WindowActions>>().lock() {
        actions.invalidate_lookups();
        actions.opening = false;
    }
    Ok(next)
}
