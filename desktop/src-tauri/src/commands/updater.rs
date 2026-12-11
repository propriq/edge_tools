use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::updater::{UpdateCheckResult, UpdateProgressEvent};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, Webview};

#[tauri::command]
pub async fn update_check(
    caller: Webview,
    state: State<'_, AppCoreState>,
    source: Option<String>,
    custom_url: Option<String>,
) -> AppResult<UpdateCheckResult> {
    require_main(&caller)?;
    let prefs = state.storage.get_preferences()?;
    let effective_source = source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(prefs.update_source.as_str());
    let effective_custom = custom_url
        .as_deref()
        .map(str::trim)
        .unwrap_or(prefs.update_custom_url.as_str());
    state
        .updater
        .check_update(effective_source, effective_custom)
        .await
}

#[tauri::command]
pub async fn update_download_and_install(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<UpdateProgressEvent> {
    require_main(&caller)?;
    state.updater.download_and_install(&app).await
}

#[tauri::command]
pub fn update_cancel(caller: Webview, state: State<'_, AppCoreState>) -> AppResult<()> {
    require_main(&caller)?;
    state.updater.cancel_download();
    Ok(())
}

#[tauri::command]
pub fn update_open_downloaded(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    reveal_folder: Option<bool>,
) -> AppResult<()> {
    require_main(&caller)?;
    state
        .updater
        .open_downloaded(&app, reveal_folder.unwrap_or(false))
}

#[tauri::command]
pub async fn update_restart_app(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_main(&caller)?;
    state.shutdown.cancel();
    for (label, win) in app.windows() {
        if label != "main" {
            let _ = win.destroy();
        }
    }
    if state.claim_shutdown() {
        let _ = tokio::time::timeout(Duration::from_secs(2), state.shutdown()).await;
    }

    // On macOS `.app` bundles, Tauri's default `app.restart()` spawns the raw Mach-O binary
    // directly while the exiting process is still alive, bypassing LaunchServices and racing with
    // WindowServer/launchservicesd after an in-place bundle swap (which can freeze WKWebView's
    // Metal compositor / DisplayLink). Wait for the current PID to exit completely, then cold-open
    // the updated `.app` cleanly through LaunchServices (`open -n`).
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(bundle) = resolve_macos_app_bundle(&exe) {
                if relaunch_macos_app_bundle_after_exit(&bundle, std::process::id()).is_ok() {
                    app.exit(0);
                    return Ok(());
                }
            }
        }
    }

    app.restart();
}

/// Resolve `/path/to/Foo.app` from `/path/to/Foo.app/Contents/MacOS/<binary>`.
fn resolve_macos_app_bundle(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.components().next_back() != Some(Component::Normal(std::ffi::OsStr::new("MacOS")))
    {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.components().next_back()
        != Some(Component::Normal(std::ffi::OsStr::new("Contents")))
    {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let ext = bundle_dir.extension().and_then(|e| e.to_str())?;
    if !ext.eq_ignore_ascii_case("app") {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

#[cfg(target_os = "macos")]
fn relaunch_macos_app_bundle_after_exit(app_bundle: &Path, pid: u32) -> std::io::Result<()> {
    use std::process::{Command, Stdio};

    Command::new("/bin/sh")
        .arg("-c")
        .arg(
            "trap '' HUP; pid=\"$1\"; app=\"$2\"; i=0; \
             while kill -0 \"$pid\" 2>/dev/null && [ \"$i\" -lt 80 ]; do \
               sleep 0.1; i=$((i + 1)); \
             done; \
             sleep 0.15; \
             open -n \"$app\"",
        )
        .arg("_")
        .arg(pid.to_string())
        .arg(app_bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_macos_app_bundle_only_for_standard_bundle_layout() {
        assert_eq!(
            resolve_macos_app_bundle(Path::new(
                "/Applications/Edge Tools.app/Contents/MacOS/edge-tools-desktop"
            )),
            Some(PathBuf::from("/Applications/Edge Tools.app"))
        );
        assert_eq!(
            resolve_macos_app_bundle(Path::new("/usr/local/bin/edge-tools-desktop")),
            None
        );
        assert_eq!(
            resolve_macos_app_bundle(Path::new(
                "/tmp/not-a-bundle/Contents/MacOS/edge-tools-desktop"
            )),
            None
        );
    }
}
