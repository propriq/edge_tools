use crate::error::{AppError, AppResult};
use crate::storage::db::Storage;
use crate::storage::migrations::insert_default_highlight_rules;
use crate::storage::models::*;
use rusqlite::{params, OptionalExtension};
use uuid::Uuid;

impl Storage {
    // ------------------------------------------------------------------
    // Bookmarks
    // ------------------------------------------------------------------

    pub fn list_bookmarks(&self) -> AppResult<Vec<Bookmark>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, scope, label, path, is_logs, sort_order
             FROM bookmarks
             ORDER BY scope DESC, sort_order ASC, label ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Bookmark {
                    id: r.get(0)?,
                    scope: r.get(1)?,
                    label: r.get(2)?,
                    path: r.get(3)?,
                    is_logs: r.get::<_, i64>(4)? != 0,
                    sort_order: r.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn upsert_bookmark(
        &self,
        id: Option<String>,
        scope: &str,
        label: &str,
        path: &str,
        is_logs: bool,
    ) -> AppResult<Bookmark> {
        if scope != "remote" && scope != "local" {
            return Err(AppError::InvalidInput("书签作用域必须为 remote 或 local".into()));
        }
        let label = label.trim();
        let path = path.trim();
        if label.is_empty() || path.is_empty() {
            return Err(AppError::InvalidInput("书签名称和路径不能为空".into()));
        }
        let conn = self.lock_conn()?;
        let bm_id = id.unwrap_or_else(|| format!("bm-{}", Uuid::new_v4().simple()));
        let max_order: i32 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM bookmarks WHERE scope = ?1",
            [scope],
            |r| r.get(0),
        )?;
        conn.execute(
            "INSERT INTO bookmarks (id, scope, label, path, is_logs, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(scope, path) DO UPDATE SET
                label = excluded.label,
                is_logs = excluded.is_logs",
            params![bm_id, scope, label, path, i64::from(is_logs), max_order + 1],
        )?;
        let saved = conn.query_row(
            "SELECT id, scope, label, path, is_logs, sort_order FROM bookmarks WHERE scope = ?1 AND path = ?2",
            params![scope, path],
            |r| {
                Ok(Bookmark {
                    id: r.get(0)?,
                    scope: r.get(1)?,
                    label: r.get(2)?,
                    path: r.get(3)?,
                    is_logs: r.get::<_, i64>(4)? != 0,
                    sort_order: r.get(5)?,
                })
            },
        )?;
        Ok(saved)
    }

    pub fn delete_bookmark(&self, id: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM bookmarks WHERE id = ?1", [id])?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Terminal Snippets
    // ------------------------------------------------------------------

    pub fn list_snippets(&self) -> AppResult<Vec<TerminalSnippet>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, label, command, description, scope_type, scope_id, category,
                    exec_mode, cwd, skip_device_init, confirm_before_run, sort_order
             FROM terminal_snippets ORDER BY sort_order ASC, label ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(TerminalSnippet {
                    id: r.get(0)?,
                    label: r.get(1)?,
                    command: r.get(2)?,
                    description: r.get(3)?,
                    scope_type: r.get(4)?,
                    scope_id: r.get(5)?,
                    category: r.get(6)?,
                    exec_mode: r.get(7)?,
                    cwd: r.get(8)?,
                    skip_device_init: r.get::<_, i64>(9)? != 0,
                    confirm_before_run: r.get::<_, i64>(10)? != 0,
                    sort_order: r.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn upsert_snippet(
        &self,
        id: Option<String>,
        label: &str,
        command: &str,
        description: &str,
    ) -> AppResult<TerminalSnippet> {
        self.upsert_snippet_input(UpsertSnippetInput {
            id,
            label: label.to_string(),
            command: command.to_string(),
            description: Some(description.to_string()),
            ..Default::default()
        })
    }

    pub fn upsert_snippet_input(&self, input: UpsertSnippetInput) -> AppResult<TerminalSnippet> {
        let label = input.label.trim();
        let command = input.command.replace("\r\n", "\n");
        let command = command.trim();
        if label.is_empty() || command.is_empty() {
            return Err(AppError::InvalidInput("命令名称和内容不能为空".into()));
        }
        let scope_type = match input.scope_type.as_deref().unwrap_or("global") {
            "global" => "global",
            "group" => "group",
            "device" => "device",
            _ => return Err(AppError::InvalidInput("不支持的快捷指令作用域".into())),
        };
        let scope_id = if scope_type == "global" {
            None
        } else {
            let trimmed = input
                .scope_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if trimmed.is_none() {
                return Err(AppError::InvalidInput("设备或分组作用域必须指定目标 ID".into()));
            }
            trimmed
        };
        let exec_mode = match input.exec_mode.as_deref().unwrap_or("run") {
            "run" => "run",
            "insert" => "insert",
            "new_tab" => "new_tab",
            "split_right" => "split_right",
            _ => return Err(AppError::InvalidInput("不支持的执行方式".into())),
        };
        let description_opt = input.description.as_deref().map(|s| s.trim().to_string());
        let category_opt = input.category.as_deref().map(|s| s.trim().to_string());
        let cwd = input.cwd.as_deref().unwrap_or("").trim().to_string();
        let skip_device_init = input.skip_device_init.unwrap_or(false);
        let confirm_before_run = input.confirm_before_run.unwrap_or(false);

        let conn = self.lock_conn()?;
        if scope_type == "device" {
            if let Some(ref did) = scope_id {
                let exists: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM devices WHERE id = ?1)",
                    [did],
                    |r| r.get(0),
                )?;
                if !exists {
                    return Err(AppError::NotFound(format!("关联设备不存在: {did}")));
                }
            }
        } else if scope_type == "group" {
            if let Some(ref gid) = scope_id {
                let exists: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM device_groups WHERE id = ?1)",
                    [gid],
                    |r| r.get(0),
                )?;
                if !exists {
                    return Err(AppError::NotFound(format!("关联分组不存在: {gid}")));
                }
            }
        }

        let sid = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("sn-{}", Uuid::new_v4().simple()));
        let existing_meta: Option<(String, String)> = conn
            .query_row(
                "SELECT description, category FROM terminal_snippets WHERE id = ?1",
                [&sid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let effective_description = description_opt
            .or_else(|| existing_meta.as_ref().map(|m| m.0.clone()))
            .unwrap_or_default();
        let effective_category = category_opt
            .or_else(|| existing_meta.as_ref().map(|m| m.1.clone()))
            .unwrap_or_default();

        let max_order: i32 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM terminal_snippets",
            [],
            |r| r.get(0),
        )?;
        conn.execute(
            "INSERT INTO terminal_snippets (
                id, label, command, description, scope_type, scope_id, category,
                exec_mode, cwd, skip_device_init, confirm_before_run, sort_order
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                label = excluded.label,
                command = excluded.command,
                description = excluded.description,
                scope_type = excluded.scope_type,
                scope_id = excluded.scope_id,
                category = excluded.category,
                exec_mode = excluded.exec_mode,
                cwd = excluded.cwd,
                skip_device_init = excluded.skip_device_init,
                confirm_before_run = excluded.confirm_before_run",
            params![
                sid,
                label,
                command,
                effective_description,
                scope_type,
                scope_id,
                effective_category,
                exec_mode,
                cwd,
                i64::from(skip_device_init),
                i64::from(confirm_before_run),
                max_order + 1,
            ],
        )?;
        let saved = conn.query_row(
            "SELECT id, label, command, description, scope_type, scope_id, category,
                    exec_mode, cwd, skip_device_init, confirm_before_run, sort_order
             FROM terminal_snippets WHERE id = ?1",
            [&sid],
            |r| {
                Ok(TerminalSnippet {
                    id: r.get(0)?,
                    label: r.get(1)?,
                    command: r.get(2)?,
                    description: r.get(3)?,
                    scope_type: r.get(4)?,
                    scope_id: r.get(5)?,
                    category: r.get(6)?,
                    exec_mode: r.get(7)?,
                    cwd: r.get(8)?,
                    skip_device_init: r.get::<_, i64>(9)? != 0,
                    confirm_before_run: r.get::<_, i64>(10)? != 0,
                    sort_order: r.get(11)?,
                })
            },
        )?;
        Ok(saved)
    }

    pub fn delete_snippet(&self, id: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM terminal_snippets WHERE id = ?1", [id])?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Highlight Rules
    // ------------------------------------------------------------------

    pub fn list_highlight_rules(&self) -> AppResult<Vec<HighlightRule>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, keyword, tone, enabled, is_regex, case_sensitive, whole_word, sort_order
             FROM highlight_rules ORDER BY sort_order ASC, id ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(HighlightRule {
                    id: r.get(0)?,
                    keyword: r.get(1)?,
                    tone: r.get(2)?,
                    enabled: r.get::<_, i64>(3)? != 0,
                    is_regex: r.get::<_, i64>(4)? != 0,
                    case_sensitive: r.get::<_, i64>(5)? != 0,
                    whole_word: r.get::<_, i64>(6)? != 0,
                    sort_order: r.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_highlight_rule(
        &self,
        id: Option<String>,
        keyword: &str,
        tone: &str,
        enabled: bool,
        is_regex: bool,
        case_sensitive: bool,
        whole_word: bool,
    ) -> AppResult<HighlightRule> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Err(AppError::InvalidInput("关键字不能为空".into()));
        }
        if !matches!(
            tone,
            "err" | "warn" | "amber" | "ok" | "teal" | "cyan" | "info" | "indigo" | "purple" | "pink"
        ) {
            return Err(AppError::InvalidInput("不支持的高亮色调".into()));
        }
        let conn = self.lock_conn()?;
        let rid = id.unwrap_or_else(|| format!("hl-{}", Uuid::new_v4().simple()));
        let max_order: i32 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM highlight_rules",
            [],
            |r| r.get(0),
        )?;
        conn.execute(
            "INSERT INTO highlight_rules
                (id, keyword, tone, enabled, is_regex, case_sensitive, whole_word, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                keyword = excluded.keyword,
                tone = excluded.tone,
                enabled = excluded.enabled,
                is_regex = excluded.is_regex,
                case_sensitive = excluded.case_sensitive,
                whole_word = excluded.whole_word",
            params![
                rid,
                keyword,
                tone,
                i64::from(enabled),
                i64::from(is_regex),
                i64::from(case_sensitive),
                i64::from(whole_word),
                max_order + 1
            ],
        )?;
        let saved = conn.query_row(
            "SELECT id, keyword, tone, enabled, is_regex, case_sensitive, whole_word, sort_order
             FROM highlight_rules WHERE id = ?1",
            [&rid],
            |r| {
                Ok(HighlightRule {
                    id: r.get(0)?,
                    keyword: r.get(1)?,
                    tone: r.get(2)?,
                    enabled: r.get::<_, i64>(3)? != 0,
                    is_regex: r.get::<_, i64>(4)? != 0,
                    case_sensitive: r.get::<_, i64>(5)? != 0,
                    whole_word: r.get::<_, i64>(6)? != 0,
                    sort_order: r.get(7)?,
                })
            },
        )?;
        Ok(saved)
    }

    pub fn delete_highlight_rule(&self, id: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM highlight_rules WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn reset_default_highlight_rules(&self) -> AppResult<Vec<HighlightRule>> {
        let conn = self.lock_conn()?;
        insert_default_highlight_rules(&conn)?;
        drop(conn);
        self.list_highlight_rules()
    }

    // ------------------------------------------------------------------
    // Preferences & Generic KV
    // ------------------------------------------------------------------

    pub fn get_preferences(&self) -> AppResult<AppPreferences> {
        let raw = self.get_pref_raw("app_preferences")?;
        match raw {
            Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
            None => Ok(AppPreferences::default()),
        }
    }

    pub fn save_preferences(&self, prefs: &AppPreferences) -> AppResult<AppPreferences> {
        let mut clean = prefs.clone();
        clean.font_size = clean.font_size.clamp(10, 20);
        clean.max_log_lines = clean.max_log_lines.clamp(1_000, 200_000);
        clean.max_warm_devices = clean.max_warm_devices.clamp(1, 12);
        clean.warm_idle_timeout_secs = clean.warm_idle_timeout_secs.clamp(30, 3600);
        if clean.terminal_idle_timeout_secs > 0 {
            clean.terminal_idle_timeout_secs = clean.terminal_idle_timeout_secs.clamp(60, 86_400);
        }
        clean.keepalive_interval_secs = clean.keepalive_interval_secs.clamp(2, 60);
        if !matches!(
            clean.update_source.as_str(),
            "auto" | "gitee" | "github" | "custom"
        ) {
            clean.update_source = "auto".into();
        }
        clean.update_custom_url = clean.update_custom_url.trim().to_string();
        self.set_pref_raw("app_preferences", &serde_json::to_string(&clean)?)?;
        Ok(clean)
    }

    pub fn get_pref_raw(&self, key: &str) -> AppResult<Option<String>> {
        let conn = self.lock_conn()?;
        let val: Option<String> = conn
            .query_row(
                "SELECT value_json FROM app_prefs WHERE key = ?1",
                [key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(val)
    }

    pub fn set_pref_raw(&self, key: &str, value_json: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO app_prefs (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value_json = excluded.value_json,
                updated_at = excluded.updated_at",
            params![key, value_json, now],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_preferences_json_without_terminal_idle_timeout_preserves_existing_fields() {
        let legacy_json = r#"{
            "uiTheme": "graphite-dark",
            "termTheme": "tokyo-night",
            "fontSize": 14,
            "defaultWrap": true,
            "groupByDay": false,
            "showSnippets": false,
            "termDefaultDock": "right",
            "maxLogLines": 25000,
            "autoReconnect": false,
            "safeIpEdit": false,
            "maxWarmDevices": 6,
            "warmIdleTimeoutSecs": 600,
            "keepaliveIntervalSecs": 10
        }"#;
        let parsed: AppPreferences = serde_json::from_str(legacy_json).expect("legacy prefs parse");
        assert_eq!(parsed.ui_theme, "graphite-dark");
        assert_eq!(parsed.font_size, 14);
        assert_eq!(parsed.max_warm_devices, 6);
        assert_eq!(parsed.warm_idle_timeout_secs, 600);
        assert_eq!(parsed.terminal_idle_timeout_secs, 3600);
    }

    #[test]
    fn save_preferences_allows_zero_infinite_terminal_timeout_and_clamps_nonzero() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = Storage::open(dir.path()).expect("temp db");
        let mut prefs = AppPreferences {
            terminal_idle_timeout_secs: 0,
            ..AppPreferences::default()
        };
        let saved = storage.save_preferences(&prefs).expect("save 0");
        assert_eq!(saved.terminal_idle_timeout_secs, 0);

        prefs.terminal_idle_timeout_secs = 10;
        let clamped_low = storage.save_preferences(&prefs).expect("clamp low");
        assert_eq!(clamped_low.terminal_idle_timeout_secs, 60);

        prefs.terminal_idle_timeout_secs = 200_000;
        let clamped_high = storage.save_preferences(&prefs).expect("clamp high");
        assert_eq!(clamped_high.terminal_idle_timeout_secs, 86_400);
    }

    #[test]
    fn scoped_snippets_and_device_startup_fields_persist_and_cleanup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = Storage::open(dir.path()).expect("temp db");
        let grp = storage.create_group("巡检机器人").expect("group");
        let dev = storage
            .create_device(CreateDeviceInput {
                name: "Robot-Init".into(),
                host: "192.168.10.21".into(),
                group_id: Some(grp.id.clone()),
                term_init_cmd: Some("source ~/ws/setup.bash\n#wait 400\nros2 topic list".into()),
                term_auto_cd_default: Some(true),
                term_reinit_on_reconnect: Some(false),
                ..Default::default()
            })
            .expect("device");
        assert!(dev.term_auto_cd_default);
        assert!(!dev.term_reinit_on_reconnect);
        assert!(dev.term_init_cmd.contains("#wait 400"));

        let dev_sn = storage
            .upsert_snippet_input(UpsertSnippetInput {
                id: None,
                label: "进主控容器".into(),
                command: "docker exec -it robot bash".into(),
                description: Some("容器 shell".into()),
                scope_type: Some("device".into()),
                scope_id: Some(dev.id.clone()),
                category: Some("Docker".into()),
                exec_mode: Some("new_tab".into()),
                cwd: Some("~/ws".into()),
                skip_device_init: Some(true),
                confirm_before_run: Some(false),
            })
            .expect("device snippet");
        assert_eq!(dev_sn.scope_type, "device");
        assert_eq!(dev_sn.scope_id.as_deref(), Some(dev.id.as_str()));
        assert_eq!(dev_sn.exec_mode, "new_tab");
        assert!(dev_sn.skip_device_init);

        // Editing without specifying description/category preserves existing metadata
        let edited_sn = storage
            .upsert_snippet_input(UpsertSnippetInput {
                id: Some(dev_sn.id.clone()),
                label: "进主控容器2".into(),
                command: "docker exec -it robot zsh".into(),
                description: None,
                scope_type: Some("device".into()),
                scope_id: Some(dev.id.clone()),
                category: None,
                exec_mode: Some("new_tab".into()),
                cwd: Some("~/ws".into()),
                skip_device_init: Some(true),
                confirm_before_run: Some(false),
            })
            .expect("edit snippet");
        assert_eq!(edited_sn.description, "容器 shell");
        assert_eq!(edited_sn.category, "Docker");

        let grp_sn = storage
            .upsert_snippet_input(UpsertSnippetInput {
                id: None,
                label: "重启服务".into(),
                command: "sudo systemctl restart {{service:robot-core}}".into(),
                scope_type: Some("group".into()),
                scope_id: Some(grp.id.clone()),
                confirm_before_run: Some(true),
                ..Default::default()
            })
            .expect("group snippet");
        assert!(grp_sn.confirm_before_run);

        // Deleting group demotes group-scoped snippet to global; deleting device removes device-scoped snippet
        storage.delete_group(&grp.id).expect("delete group");
        storage.delete_device(&dev.id).expect("delete device");
        let remaining = storage.list_snippets().expect("list snippets");
        assert!(!remaining.iter().any(|s| s.id == dev_sn.id));
        let demoted = remaining
            .iter()
            .find(|s| s.id == grp_sn.id)
            .expect("group snippet kept as global");
        assert_eq!(demoted.scope_type, "global");
        assert_eq!(demoted.scope_id, None);
    }
}
