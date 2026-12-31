use std::path::PathBuf;

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: core_foundation::dictionary::CFDictionaryRef) -> u8;
    static kAXTrustedCheckOptionPrompt: core_foundation::string::CFStringRef;
}

pub fn trusted() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        AXIsProcessTrusted() != 0
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

fn bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors()
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .map(PathBuf::from)
}

#[derive(serde::Serialize)]
pub struct Permission {
    trusted: bool,
    bundled: bool,
}

#[tauri::command]
pub fn desktop_permission() -> Permission {
    Permission {
        trusted: trusted(),
        bundled: bundle().is_some(),
    }
}

#[tauri::command]
pub async fn permission_settings(reveal: bool) -> Result<(), String> {
    let mut open = tokio::process::Command::new("/usr/bin/open");
    if reveal {
        open.arg("-R")
            .arg(bundle().ok_or("実行中のアプリが見つかりません。")?);
    } else {
        #[cfg(target_os = "macos")]
        unsafe {
            use core_foundation::{
                base::TCFType, boolean::CFBoolean, dictionary::CFDictionary, string::CFString,
            };
            let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
            let options = CFDictionary::from_CFType_pairs(&[(key, CFBoolean::true_value())]);
            AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
        }
        open.arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    }
    let status = open.status().await.map_err(|err| err.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("画面を開けませんでした。".into())
    }
}
