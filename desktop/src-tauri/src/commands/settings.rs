use super::{require_main, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::storage::{
    AppPreferences, BoardPresetRecord, Bookmark, BundleImportOptions, BundleImportReport,
    BundleSections, HighlightRule, LegacyImportReport, TeamInventoryBundle, TerminalSnippet,
    UpsertBoardPresetInput, UpsertSnippetInput, UpsertWebShortcutInput, WebShortcutRecord,
};
use tauri::{AppHandle, Emitter, State, Webview};

#[tauri::command]
pub async fn prefs_save(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    prefs: AppPreferences,
) -> AppResult<AppPreferences> {
    require_main(&caller)?;
    let saved = state.storage.save_preferences(&prefs)?;
    state.runtime.reload_policy_from_storage();
    let _ = app.emit_to("mqtt", "prefs:updated", saved.clone());
    let bar_labels: Vec<String> = state
        .devweb_windows
        .lock()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    for bar_label in bar_labels {
        let _ = app.emit_to(&bar_label, "prefs:updated", saved.clone());
    }
    Ok(saved)
}

#[tauri::command]
pub async fn bookmark_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: Option<String>,
    scope: String,
    label: String,
    path: String,
    is_logs: bool,
) -> AppResult<Bookmark> {
    require_main(&caller)?;
    state
        .storage
        .upsert_bookmark(id, &scope, &label, &path, is_logs)
}

#[tauri::command]
pub async fn bookmark_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.storage.delete_bookmark(&id)
}

#[tauri::command]
pub async fn web_shortcut_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertWebShortcutInput,
) -> AppResult<WebShortcutRecord> {
    require_main(&caller)?;
    state.storage.upsert_web_shortcut(input)
}

#[tauri::command]
pub async fn web_shortcut_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.storage.delete_web_shortcut(&id)
}

#[tauri::command]
pub async fn snippet_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertSnippetInput,
) -> AppResult<TerminalSnippet> {
    require_main(&caller)?;
    state.storage.upsert_snippet_input(input)
}

#[tauri::command]
pub async fn snippet_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.storage.delete_snippet(&id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn highlight_rule_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: Option<String>,
    keyword: String,
    tone: String,
    enabled: bool,
    is_regex: Option<bool>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
) -> AppResult<HighlightRule> {
    require_main(&caller)?;
    state.storage.upsert_highlight_rule(
        id,
        &keyword,
        &tone,
        enabled,
        is_regex.unwrap_or(false),
        case_sensitive.unwrap_or(false),
        whole_word.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn highlight_rule_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.storage.delete_highlight_rule(&id)
}

#[tauri::command]
pub async fn highlight_rules_reset_defaults(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<Vec<HighlightRule>> {
    require_main(&caller)?;
    state.storage.reset_default_highlight_rules()
}

#[tauri::command]
pub async fn board_preset_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertBoardPresetInput,
) -> AppResult<BoardPresetRecord> {
    require_main(&caller)?;
    state.storage.upsert_board_preset(input)
}

#[tauri::command]
pub async fn board_preset_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.storage.delete_board_preset(&id)
}

#[tauri::command]
pub async fn board_presets_reorder(
    caller: Webview,
    state: State<'_, AppCoreState>,
    ids: Vec<String>,
) -> AppResult<Vec<BoardPresetRecord>> {
    require_main(&caller)?;
    state.storage.reorder_board_presets(&ids)
}

#[tauri::command]
pub async fn board_presets_reset_defaults(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<Vec<BoardPresetRecord>> {
    require_main(&caller)?;
    state.storage.reset_default_board_presets()
}

#[tauri::command]
pub async fn team_bundle_export(
    caller: Webview,
    state: State<'_, AppCoreState>,
    sections: Option<BundleSections>,
    passphrase: Option<String>,
) -> AppResult<TeamInventoryBundle> {
    require_main(&caller)?;
    let pass = passphrase.as_deref().map(str::trim).filter(|s| !s.is_empty());
    state
        .storage
        .export_team_bundle_with_passphrase(sections.unwrap_or_default(), pass)
}

#[tauri::command]
pub async fn team_bundle_import(
    caller: Webview,
    state: State<'_, AppCoreState>,
    bundle: TeamInventoryBundle,
    options: Option<BundleImportOptions>,
) -> AppResult<BundleImportReport> {
    require_main(&caller)?;
    state
        .storage
        .import_team_bundle_with_options(bundle, options.unwrap_or_default())
}

#[tauri::command]
pub async fn legacy_import_from_file(
    caller: Webview,
    state: State<'_, AppCoreState>,
    db_path: String,
) -> AppResult<LegacyImportReport> {
    require_main(&caller)?;
    let path = std::path::PathBuf::from(db_path.trim());
    if !path.is_file() {
        return Err(AppError::NotFound(format!(
            "未找到旧版数据库文件: {}",
            path.display()
        )));
    }
    crate::storage::legacy_import::import_from_legacy_path(&state.storage, &path, None)
}
