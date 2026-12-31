use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

const NOT_FOUND: i32 = -25300;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Api {
    History,
    Jev,
}

impl Api {
    fn entry(self) -> (&'static str, &'static str) {
        match self {
            Self::History => ("com.kazuhideoki.agentbaton.history", "OPENAI_API_KEY"),
            Self::Jev => ("com.kazuhideoki.agentbaton.jev", "TYPESAFE_API_KEY"),
        }
    }

    fn environment(self) -> Option<String> {
        std::env::var(self.entry().1)
            .ok()
            .map(|key| key.trim().to_owned())
            .filter(|key| !key.is_empty())
    }

    async fn stored(self) -> Result<Option<String>, String> {
        let (service, account) = self.entry();
        tokio::task::spawn_blocking(move || match get_generic_password(service, account) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| "保存済みのキーを読み取れません。".into()),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(format!("Keychain を読み取れません（{}）。", e.code())),
        })
        .await
        .map_err(|_| "Keychain の読み取りを完了できませんでした。".to_string())?
    }

    pub async fn resolve(self) -> Result<Option<String>, String> {
        if !self.enabled() {
            return Ok(None);
        }
        if let Some(key) = self.environment() {
            return Ok(Some(key));
        }
        self.stored().await
    }
}

#[tauri::command]
pub async fn api_key_status(api: Api, settings: Option<bool>) -> serde_json::Value {
    // Never request Keychain access at startup for a disabled feature.
    let enabled = api.enabled();
    let saved = if enabled || settings.unwrap_or(false) {
        api.stored().await
    } else {
        Ok(None)
    };
    serde_json::json!({
        "enabled": enabled,
        "directory": state_dir(),
        "environment": api.environment().is_some(),
        "stored": matches!(saved, Ok(Some(_))),
        "storedError": saved.err()
    })
}

#[tauri::command]
pub async fn change_api_key(api: Api, key: Option<String>) -> Result<(), String> {
    let (service, account) = api.entry();
    tokio::task::spawn_blocking(move || {
        let result = match key {
            Some(value) if !value.trim().is_empty() => {
                set_generic_password(service, account, value.trim().as_bytes())
            }
            Some(_) => return Err("API キーを入力してください。".into()),
            None => delete_generic_password(service, account).or_else(|e| {
                if e.code() == NOT_FOUND {
                    Ok(())
                } else {
                    Err(e)
                }
            }),
        };
        result.map_err(|e| format!("Keychain を更新できません（{}）。", e.code()))
    })
    .await
    .map_err(|_| "Keychain の更新を完了できませんでした。".to_string())?
}

// Consent is independent of credentials and absent on upgrades as well as fresh installs.
// Python rechecks the same marker immediately before each outbound request.
fn state_dir() -> std::path::PathBuf {
    std::env::var_os("BATON_STATE_DIR")
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Application Support/Agent Baton")
        })
}

impl Api {
    fn consent(self) -> std::path::PathBuf {
        state_dir().join(match self {
            Self::History => "history.enabled",
            Self::Jev => "jev.enabled",
        })
    }

    pub fn enabled(self) -> bool {
        std::fs::read(self.consent()).is_ok_and(|bytes| bytes == b"1")
    }
}

#[tauri::command]
pub fn set_ai_enabled(api: Api, enabled: bool) -> Result<(), String> {
    use std::fs;
    let path = api.consent();
    if enabled {
        fs::create_dir_all(state_dir()).map_err(|e| e.to_string())?;
        let mut temp = tempfile::NamedTempFile::new_in(state_dir()).map_err(|e| e.to_string())?;
        std::io::Write::write_all(&mut temp, b"1").map_err(|e| e.to_string())?;
        temp.persist(path).map_err(|e| e.to_string())?;
    } else if let Err(e) = fs::remove_file(path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(e.to_string());
        }
    }
    Ok(())
}
