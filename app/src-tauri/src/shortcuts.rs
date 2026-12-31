use std::{fs, io, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

const DEFAULTS: [&str; 3] = ["Ctrl+Option+B", "Ctrl+Option+P", "Ctrl+Option+L"];
const DEFAULT_ENABLED: [bool; 3] = [true; 3];

struct Bindings {
    labels: [String; 3],
    enabled: [bool; 3],
    keys: [Option<Shortcut>; 3],
}

fn reserved(key: Shortcut) -> bool {
    use Code::*;
    let cmd = Modifiers::SUPER;
    match key.key {
        KeyF | KeyK | Enter | NumpadEnter | Digit1 | Digit2 | Digit3 | Digit4 | Digit5 | Digit6
        | Digit7 | Digit8 | Digit9 | Numpad1 | Numpad2 | Numpad3 | Numpad4 | Numpad5
        | Numpad6 | Numpad7 | Numpad8 | Numpad9 | Comma | KeyQ | KeyW | KeyM | KeyA | KeyX | KeyC | KeyV => key.mods == cmd,
        KeyZ => key.mods == cmd || key.mods == cmd | Modifiers::SHIFT,
        KeyH => key.mods == cmd || key.mods == cmd | Modifiers::ALT,
        _ => false,
    }
}

fn text_key(code: Code) -> bool {
    use Code::*;
    let name = code.to_string();
    name.starts_with("Key")
        || name.starts_with("Digit")
        || name.starts_with("Numpad")
        || matches!(
            code,
            Backquote
                | Backslash
                | BracketLeft
                | BracketRight
                | Comma
                | Equal
                | IntlBackslash
                | IntlRo
                | IntlYen
                | Minus
                | Period
                | Quote
                | Semicolon
                | Slash
                | Space
        )
}

impl Bindings {
    fn parse(labels: [String; 3], enabled: [bool; 3]) -> Result<Self, String> {
        fn key(label: &str) -> Result<Shortcut, String> {
            if label.is_empty() {
                return Err("ショートカットキーを入力してください。".into());
            }
            let key: Shortcut = label
                .parse()
                .map_err(|_| format!("「{label}」を認識できません。"))?;
            if !key
                .mods
                .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
            {
                return Err("Ctrl、Option、Cmd のいずれかを指定してください。".into());
            }
            if !key.mods.intersects(Modifiers::CONTROL | Modifiers::SUPER) && text_key(key.key) {
                return Err("文字入力に使うキーには Ctrl または Cmd を追加してください。".into());
            }
            if reserved(key) {
                return Err(format!("「{label}」はアプリ内で使用しています。"));
            }
            Ok(key)
        }
        let keys = [
            if enabled[0] { Some(key(&labels[0])?) } else { None },
            if enabled[1] { Some(key(&labels[1])?) } else { None },
            if enabled[2] { Some(key(&labels[2])?) } else { None },
        ];
        if keys
            .iter()
            .enumerate()
            .any(|(i, key)| key.is_some() && keys[..i].contains(key))
        {
            return Err("各操作には異なるキーを指定してください。".into());
        }
        Ok(Self {
            labels,
            enabled,
            keys,
        })
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("shortcuts.json"))
}

fn normalize_labels(mut labels: Vec<String>) -> Result<[String; 3], String> {
    if labels.len() == 2 {
        // Existing users may already use the new default for another action.
        for candidate in [DEFAULTS[2], "Ctrl+Shift+L", "Cmd+Option+L"] {
            let key = candidate.parse::<Shortcut>().unwrap();
            if !labels
                .iter()
                .any(|label| label.parse::<Shortcut>().ok() == Some(key))
            {
                labels.push(candidate.into());
                break;
            }
        }
    }
    labels
        .try_into()
        .map_err(|_| "ショートカット設定の件数が不正です。".into())
}

fn decode_config(bytes: &[u8]) -> Result<([String; 3], [bool; 3]), String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    if value.is_array() {
        let labels: Vec<String> = serde_json::from_value(value).map_err(|e| e.to_string())?;
        return Ok((normalize_labels(labels)?, DEFAULT_ENABLED));
    }
    let object = value
        .as_object()
        .ok_or_else(|| "ショートカット設定の形式が不正です。".to_owned())?;
    let labels_value = object
        .get("labels")
        .cloned()
        .ok_or_else(|| "ショートカット設定に labels がありません。".to_owned())?;
    let labels: Vec<String> = serde_json::from_value(labels_value).map_err(|e| e.to_string())?;
    let labels = normalize_labels(labels)?;
    let enabled = match object.get("enabled") {
        Some(raw) => {
            let list: Vec<bool> =
                serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
            list.try_into()
                .map_err(|_| "ショートカット設定の有効状態の件数が不正です。".to_owned())?
        }
        None => DEFAULT_ENABLED,
    };
    Ok((labels, enabled))
}

fn encode_config(labels: &[String; 3], enabled: &[bool; 3]) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "labels": labels,
        "enabled": enabled,
    }))
    .unwrap()
}

fn load(path: PathBuf) -> Result<Bindings, String> {
    let (labels, enabled) = match fs::read(path) {
        Ok(bytes) => decode_config(&bytes)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => (DEFAULTS.map(String::from), DEFAULT_ENABLED),
        Err(e) => return Err(e.to_string()),
    };
    Bindings::parse(labels, enabled)
}

pub struct ShortcutState {
    current: Mutex<Bindings>,
    saving: Mutex<()>,
}

pub fn setup(app: &AppHandle) {
    let bindings = path(app).and_then(load).unwrap_or_else(|e| {
        eprintln!("ショートカット設定を読み込めません: {e}");
        Bindings::parse(DEFAULTS.map(String::from), DEFAULT_ENABLED).unwrap()
    });
    for key in bindings.keys.into_iter().flatten() {
        if let Err(e) = app.global_shortcut().register(key) {
            eprintln!("{key} を登録できません: {e}");
        }
    }
    app.manage(ShortcutState {
        current: Mutex::new(bindings),
        saving: Mutex::new(()),
    });
}

pub fn action(app: &AppHandle, key: &Shortcut) -> Option<usize> {
    app.try_state::<ShortcutState>()?
        .current
        .lock()
        .ok()?
        .keys
        .iter()
        .position(|k| k.as_ref() == Some(key))
}

fn snapshot(app: &AppHandle, bindings: &Bindings) -> serde_json::Value {
    serde_json::json!({
        "labels": bindings.labels,
        "enabled": bindings.enabled,
        "available": bindings
            .keys
            .map(|key| key.is_some_and(|k| app.global_shortcut().is_registered(k)))
    })
}

#[tauri::command]
pub fn shortcut_settings(
    app: AppHandle,
    state: tauri::State<'_, ShortcutState>,
) -> serde_json::Value {
    snapshot(&app, &state.current.lock().unwrap())
}

#[tauri::command]
pub fn save_shortcuts(
    app: AppHandle,
    state: tauri::State<'_, ShortcutState>,
    labels: [String; 3],
    enabled: [bool; 3],
) -> Result<serde_json::Value, String> {
    let _saving = state.saving.try_lock().map_err(|_| "設定を保存中です。")?;
    let next = Bindings::parse(labels.map(|s| s.trim().to_owned()), enabled)?;
    let path = path(&app)?;
    let temp = path.with_extension("tmp");
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let registry = app.global_shortcut();
    let previous = state.current.lock().unwrap().keys;
    let mut added = Vec::new();
    let result = (|| {
        for (label, key) in next.labels.iter().zip(next.keys) {
            if let Some(key) = key {
                if !registry.is_registered(key) {
                    registry.register(key).map_err(|e| {
                        format!(
                            "「{label}」を登録できません。ほかの組み合わせを試してください。({e})"
                        )
                    })?;
                    added.push(key);
                }
            }
        }
        fs::write(&temp, encode_config(&next.labels, &next.enabled))
            .and_then(|_| fs::rename(&temp, path))
            .map_err(|e| format!("設定を保存できません。{e}"))
    })();
    if let Err(e) = result {
        for key in added {
            let _ = registry.unregister(key);
        }
        return Err(e);
    }
    for key in previous.into_iter().flatten() {
        if !next.keys.contains(&Some(key)) && registry.is_registered(key) {
            if let Err(e) = registry.unregister(key) {
                eprintln!("{key} を解除できません: {e}");
            }
        }
    }
    let result = snapshot(&app, &next);
    *state.current.lock().unwrap() = next;
    Ok(result)
}

#[cfg(test)]
mod requirements {
    use super::*;

    #[test]
    fn unsafe_or_conflicting_global_shortcuts_are_rejected_from_saved_settings() {
        let config = tempfile::NamedTempFile::new().unwrap();
        for (label, enabled, accepted) in [
            ("Shift+B", true, false),
            ("Option+E", true, false),
            ("Cmd+C", true, false),
            ("Cmd+4", true, false),
            ("Cmd+Numpad9", true, false),
            ("Ctrl+Option+P", true, false),
            ("Ctrl+F", true, true),
            ("Cmd+C", false, true),
        ] {
            let settings = serde_json::json!({
                "labels": [label, "Ctrl+Option+P", "Ctrl+Option+L"],
                "enabled": [enabled, true, true]
            });
            fs::write(config.path(), settings.to_string()).unwrap();
            assert_eq!(load(config.path().to_owned()).is_ok(), accepted, "{label}");
        }
    }
}
