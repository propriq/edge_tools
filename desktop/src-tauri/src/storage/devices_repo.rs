use crate::error::{AppError, AppResult};
use crate::storage::db::{device_secret_key, route_secret_key, Storage};
use crate::storage::models::*;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;
use uuid::Uuid;

pub(crate) fn home_dir_for_username(kind: &str, username: &str) -> String {
    if kind == "local" {
        return "~".to_string();
    }
    let user = username.trim();
    if user.is_empty() {
        return "~".to_string();
    }
    if user == "root" {
        return "/root".to_string();
    }
    format!("/home/{user}")
}

pub(crate) fn default_log_root_for_user(kind: &str, username: &str) -> String {
    format!("{}/workspace/logs", home_dir_for_username(kind, username))
}

pub(crate) fn default_work_dir_for_user(kind: &str, username: &str) -> String {
    format!("{}/workspace", home_dir_for_username(kind, username))
}

/// If `raw` is a home-scoped absolute path belonging to a different user (e.g. `/home/erc2500/...`
/// or `/root/...`), rewrite its home prefix to match `username`. Returns `None` if `raw` already
/// matches `username`, is not home-scoped, or `username` is empty.
pub(crate) fn adapt_home_path_for_username(raw: &str, username: &str) -> Option<String> {
    let user = username.trim();
    if user.is_empty() {
        return None;
    }
    let target_home = if user == "root" {
        "/root".to_string()
    } else {
        format!("/home/{user}")
    };
    let p = raw.trim();
    let suffix = if p == "/root" {
        ""
    } else if let Some(rest) = p.strip_prefix("/root/") {
        rest
    } else {
        let after_home = p.strip_prefix("/home/")?;
        if let Some(idx) = after_home.find('/') {
            let owner = &after_home[..idx];
            if owner.is_empty() {
                return None;
            }
            &after_home[idx + 1..]
        } else if !after_home.is_empty() {
            ""
        } else {
            return None;
        }
    };
    let adapted = if suffix.is_empty() {
        target_home
    } else {
        format!("{target_home}/{suffix}")
    };
    if adapted == p {
        None
    } else {
        Some(adapted)
    }
}

impl Storage {
    // ------------------------------------------------------------------
    // Device Groups
    // ------------------------------------------------------------------

    pub fn list_groups(&self) -> AppResult<Vec<DeviceGroup>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, sort_order, created_at
             FROM device_groups
             ORDER BY CASE WHEN id = 'ungrouped' THEN 1 ELSE 0 END, sort_order ASC, name ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(DeviceGroup {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    sort_order: row.get(2)?,
                    created_at: row.get(3)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn create_group(&self, name: &str) -> AppResult<DeviceGroup> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("分组名称不能为空".into()));
        }
        let conn = self.lock_conn()?;
        let max_order: i32 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM device_groups WHERE id != 'ungrouped'",
            [],
            |r| r.get(0),
        )?;
        let id = format!("grp-{}", Uuid::new_v4().simple());
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO device_groups (id, name, sort_order, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, trimmed, max_order + 1, now],
        )?;
        Ok(DeviceGroup {
            id,
            name: trimmed.to_string(),
            sort_order: max_order + 1,
            created_at: now,
        })
    }

    pub fn rename_group(&self, id: &str, new_name: &str) -> AppResult<DeviceGroup> {
        if id == "ungrouped" {
            return Err(AppError::InvalidInput("内置未分组不可重命名".into()));
        }
        let trimmed = new_name.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("分组名称不能为空".into()));
        }
        let conn = self.lock_conn()?;
        let changed = conn.execute(
            "UPDATE device_groups SET name = ?1 WHERE id = ?2",
            params![trimmed, id],
        )?;
        if changed == 0 {
            return Err(AppError::NotFound(format!("分组 {id} 不存在")));
        }
        let grp = conn.query_row(
            "SELECT id, name, sort_order, created_at FROM device_groups WHERE id = ?1",
            [id],
            |row| {
                Ok(DeviceGroup {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    sort_order: row.get(2)?,
                    created_at: row.get(3)?,
                })
            },
        )?;
        Ok(grp)
    }

    /// Safe group deletion: moves member devices to `ungrouped` before deleting the group.
    pub fn delete_group(&self, id: &str) -> AppResult<usize> {
        if id == "ungrouped" {
            return Err(AppError::InvalidInput("内置未分组不可删除".into()));
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let moved = tx.execute(
            "UPDATE devices SET group_id = 'ungrouped', updated_at = ?1 WHERE group_id = ?2",
            params![chrono::Utc::now().to_rfc3339(), id],
        )?;
        tx.execute(
            "UPDATE terminal_snippets SET scope_type = 'global', scope_id = NULL WHERE scope_type = 'group' AND scope_id = ?1",
            [id],
        )?;
        let deleted = tx.execute("DELETE FROM device_groups WHERE id = ?1", [id])?;
        if deleted == 0 {
            return Err(AppError::NotFound(format!("分组 {id} 不存在")));
        }
        tx.commit()?;
        Ok(moved)
    }

    // ------------------------------------------------------------------
    // Devices & Routes
    // ------------------------------------------------------------------

    pub fn list_devices(&self) -> AppResult<Vec<DeviceRecord>> {
        let conn = self.lock_conn()?;
        let secret_keys = self.list_secret_keys_locked(&conn)?;
        let routes_all = self.list_all_routes_locked(&conn, &secret_keys)?;

        let mut stmt = conn.prepare(
            "SELECT id, name, short_code, kind, group_id, favorite, host, port, username,
                    auth_type, key_path, jump_device_id, is_jump_host, host_device_id, board_role,
                    log_root, default_dir, term_init_cmd, term_auto_cd_default, term_reinit_on_reconnect,
                    web_port, notes, sort_order, created_at, updated_at
             FROM devices
             ORDER BY sort_order ASC, name ASC",
        )?;

        let devices = stmt
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let has_secret = secret_keys.contains(&device_secret_key(&id, "password"))
                    || secret_keys.contains(&device_secret_key(&id, "passphrase"));
                let routes = routes_all
                    .iter()
                    .filter(|r| r.device_id == id)
                    .cloned()
                    .collect();
                Ok(DeviceRecord {
                    id,
                    name: row.get(1)?,
                    short_code: row.get(2)?,
                    kind: row.get(3)?,
                    group_id: row.get(4)?,
                    favorite: row.get::<_, i64>(5)? != 0,
                    host: row.get(6)?,
                    port: row.get::<_, i64>(7)? as u16,
                    username: row.get(8)?,
                    auth_type: row.get(9)?,
                    key_path: row.get(10)?,
                    jump_device_id: row.get(11)?,
                    is_jump_host: row.get::<_, i64>(12)? != 0,
                    host_device_id: row.get(13)?,
                    board_role: row.get(14)?,
                    log_root: row.get(15)?,
                    default_dir: row.get(16)?,
                    term_init_cmd: row.get(17)?,
                    term_auto_cd_default: row.get::<_, i64>(18)? != 0,
                    term_reinit_on_reconnect: row.get::<_, i64>(19)? != 0,
                    web_port: row.get::<_, Option<i64>>(20)?.map(|p| p as u16),
                    notes: row.get(21)?,
                    sort_order: row.get(22)?,
                    has_secret,
                    routes,
                    created_at: row.get(23)?,
                    updated_at: row.get(24)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(devices)
    }

    pub fn get_device(&self, id: &str) -> AppResult<DeviceRecord> {
        let conn = self.lock_conn()?;
        self.get_device_locked(&conn, id)
    }

    fn get_device_locked(&self, conn: &Connection, id: &str) -> AppResult<DeviceRecord> {
        let secret_keys = self.list_secret_keys_locked(conn)?;
        let routes = self
            .list_all_routes_locked(conn, &secret_keys)?
            .into_iter()
            .filter(|r| r.device_id == id)
            .collect();

        let device = conn.query_row(
            "SELECT id, name, short_code, kind, group_id, favorite, host, port, username,
                    auth_type, key_path, jump_device_id, is_jump_host, host_device_id, board_role,
                    log_root, default_dir, term_init_cmd, term_auto_cd_default, term_reinit_on_reconnect,
                    web_port, notes, sort_order, created_at, updated_at
             FROM devices WHERE id = ?1",
            [id],
            |row| {
                let dev_id: String = row.get(0)?;
                let has_secret = secret_keys.contains(&device_secret_key(&dev_id, "password"))
                    || secret_keys.contains(&device_secret_key(&dev_id, "passphrase"));
                Ok(DeviceRecord {
                    id: dev_id,
                    name: row.get(1)?,
                    short_code: row.get(2)?,
                    kind: row.get(3)?,
                    group_id: row.get(4)?,
                    favorite: row.get::<_, i64>(5)? != 0,
                    host: row.get(6)?,
                    port: row.get::<_, i64>(7)? as u16,
                    username: row.get(8)?,
                    auth_type: row.get(9)?,
                    key_path: row.get(10)?,
                    jump_device_id: row.get(11)?,
                    is_jump_host: row.get::<_, i64>(12)? != 0,
                    host_device_id: row.get(13)?,
                    board_role: row.get(14)?,
                    log_root: row.get(15)?,
                    default_dir: row.get(16)?,
                    term_init_cmd: row.get(17)?,
                    term_auto_cd_default: row.get::<_, i64>(18)? != 0,
                    term_reinit_on_reconnect: row.get::<_, i64>(19)? != 0,
                    web_port: row.get::<_, Option<i64>>(20)?.map(|p| p as u16),
                    notes: row.get(21)?,
                    sort_order: row.get(22)?,
                    has_secret,
                    routes,
                    created_at: row.get(23)?,
                    updated_at: row.get(24)?,
                })
            },
        )?;
        Ok(device)
    }

    pub fn create_device(&self, input: CreateDeviceInput) -> AppResult<DeviceRecord> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(AppError::InvalidInput("设备名称不能为空".into()));
        }
        let kind = input.kind.unwrap_or_else(|| "edge".into());
        validate_kind(&kind)?;
        let auth_type = input.auth_type.unwrap_or_else(|| {
            if kind == "local" {
                "none".into()
            } else {
                "password".into()
            }
        });
        validate_auth_type(&auth_type)?;

        let host = input.host.trim().to_string();
        if kind != "local" && host.is_empty() {
            return Err(AppError::InvalidInput("主机地址不能为空".into()));
        }

        let short_code = input
            .short_code
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| derive_short_code(name, &host));
        let group_id = input
            .group_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "ungrouped".into());
        let id = format!("dev-{}", Uuid::new_v4().simple());
        let now = chrono::Utc::now().to_rfc3339();
        let mut is_jump = input.is_jump_host.unwrap_or(kind == "jump");
        let port = input.port.unwrap_or(22);
        let host_device_id = input
            .host_device_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let board_role = input
            .board_role
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let mut jump_device_id = input
            .jump_device_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;

        // Ensure group exists; if unknown fall back to ungrouped
        let group_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM device_groups WHERE id = ?1)",
            [&group_id],
            |r| r.get(0),
        )?;
        let mut effective_group = if group_exists {
            group_id
        } else {
            "ungrouped".into()
        };

        // Companion board structural guardrails:
        // 1) Host must exist, must not be local, and must not itself be a companion board (no 2-level nesting).
        // 2) Companion board locks jump_device_id = host_device_id, group_id = host.group_id, is_jump_host = false.
        if let Some(ref host_id) = host_device_id {
            if kind == "local" {
                return Err(AppError::InvalidInput("机内子板不能设为本机调试类型".into()));
            }
            let host_group = validate_companion_host(&tx, host_id)?;
            effective_group = host_group;
            jump_device_id = Some(host_id.clone());
            is_jump = false;
        } else if let Some(ref jump_id) = jump_device_id {
            if jump_id == &id {
                return Err(AppError::InvalidInput("跳板机不能指向自身".into()));
            }
            ensure_jump_target_is_not_companion(&tx, jump_id)?;
        }

        let max_order: i32 = tx.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM devices",
            [],
            |r| r.get(0),
        )?;

        let username = input.username.unwrap_or_default();
        let username = username.trim();
        let log_root = input
            .log_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_log_root_for_user(&kind, username));
        let default_dir = input
            .default_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_work_dir_for_user(&kind, username));

        let term_init_cmd = input
            .term_init_cmd
            .unwrap_or_default()
            .replace("\r\n", "\n")
            .trim()
            .to_string();
        let term_auto_cd_default = input.term_auto_cd_default.unwrap_or(false);
        let term_reinit_on_reconnect = input.term_reinit_on_reconnect.unwrap_or(true);

        tx.execute(
            "INSERT INTO devices (
                id, name, short_code, kind, group_id, favorite, host, port, username,
                auth_type, key_path, jump_device_id, is_jump_host, host_device_id, board_role,
                log_root, default_dir, term_init_cmd, term_auto_cd_default, term_reinit_on_reconnect,
                web_port, notes, sort_order, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)",
            params![
                id,
                name,
                short_code,
                kind,
                effective_group,
                i64::from(input.favorite.unwrap_or(false)),
                host,
                i64::from(port),
                username,
                auth_type,
                input.key_path.unwrap_or_default().trim(),
                jump_device_id,
                i64::from(is_jump),
                host_device_id,
                board_role,
                log_root,
                default_dir,
                term_init_cmd,
                i64::from(term_auto_cd_default),
                i64::from(term_reinit_on_reconnect),
                input.web_port.map(i64::from),
                input.notes.unwrap_or_default(),
                max_order + 1,
                now,
                now,
            ],
        )?;

        let copy_src = input
            .copy_secret_from_device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let Some(pw) = input.password.filter(|s| !s.is_empty()) {
            self.set_secret_locked(&tx, &device_secret_key(&id, "password"), "password", &pw)?;
        } else if let Some(src_id) = copy_src {
            tx.execute(
                "INSERT OR REPLACE INTO device_secrets (secret_key, secret_type, encrypted_payload, updated_at)
                 SELECT ?1, secret_type, encrypted_payload, ?3 FROM device_secrets WHERE secret_key = ?2",
                params![
                    device_secret_key(&id, "password"),
                    device_secret_key(src_id, "password"),
                    now,
                ],
            )?;
        }
        if let Some(pp) = input.passphrase.filter(|s| !s.is_empty()) {
            self.set_secret_locked(&tx, &device_secret_key(&id, "passphrase"), "passphrase", &pp)?;
        } else if let Some(src_id) = copy_src {
            tx.execute(
                "INSERT OR REPLACE INTO device_secrets (secret_key, secret_type, encrypted_payload, updated_at)
                 SELECT ?1, secret_type, encrypted_payload, ?3 FROM device_secrets WHERE secret_key = ?2",
                params![
                    device_secret_key(&id, "passphrase"),
                    device_secret_key(src_id, "passphrase"),
                    now,
                ],
            )?;
        }

        tx.commit()?;
        self.get_device_locked(&conn, &id)
    }

    pub fn update_device(&self, id: &str, input: UpdateDeviceInput) -> AppResult<DeviceRecord> {
        let mut conn = self.lock_conn()?;
        let existing = self.get_device_locked(&conn, id)?;

        let name = input
            .name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(existing.name);
        let host = input
            .host
            .map(|s| s.trim().to_string())
            .unwrap_or(existing.host);
        let short_code = input
            .short_code
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(existing.short_code);
        let kind = input.kind.unwrap_or(existing.kind);
        validate_kind(&kind)?;
        let auth_type = input.auth_type.unwrap_or(existing.auth_type);
        validate_auth_type(&auth_type)?;
        let mut group_id = input.group_id.unwrap_or(existing.group_id.clone());
        let favorite = input.favorite.unwrap_or(existing.favorite);
        let port = input.port.unwrap_or(existing.port);
        let username = input
            .username
            .map(|s| s.trim().to_string())
            .unwrap_or(existing.username);
        let key_path = input
            .key_path
            .map(|s| s.trim().to_string())
            .unwrap_or(existing.key_path);
        let mut jump_device_id = match input.jump_device_id {
            Some(explicit) => explicit.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            None => existing.jump_device_id.clone(),
        };
        let mut is_jump_host = input.is_jump_host.unwrap_or(existing.is_jump_host);
        let host_device_id = match input.host_device_id {
            Some(explicit) => explicit.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            None => existing.host_device_id.clone(),
        };
        let board_role = match input.board_role {
            Some(r) => r.trim().to_string(),
            None => existing.board_role.clone(),
        };
        let log_root = input.log_root.unwrap_or(existing.log_root);
        let default_dir = input.default_dir.unwrap_or(existing.default_dir);
        let term_init_cmd = match input.term_init_cmd {
            Some(cmd) => cmd.replace("\r\n", "\n").trim().to_string(),
            None => existing.term_init_cmd,
        };
        let term_auto_cd_default = input
            .term_auto_cd_default
            .unwrap_or(existing.term_auto_cd_default);
        let term_reinit_on_reconnect = input
            .term_reinit_on_reconnect
            .unwrap_or(existing.term_reinit_on_reconnect);
        let web_port = match input.web_port {
            Some(explicit) => explicit,
            None => existing.web_port,
        };
        let notes = input.notes.unwrap_or(existing.notes);
        let sort_order = input.sort_order.unwrap_or(existing.sort_order);
        let now = chrono::Utc::now().to_rfc3339();

        let tx = conn.transaction()?;

        if let Some(ref host_id) = host_device_id {
            if host_id == id {
                return Err(AppError::InvalidInput("设备不能挂接为自身的机内子板".into()));
            }
            if kind == "local" {
                return Err(AppError::InvalidInput("机内子板不能设为本机调试类型".into()));
            }
            let has_children: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM devices WHERE host_device_id = ?1)",
                [id],
                |r| r.get(0),
            )?;
            if has_children {
                return Err(AppError::InvalidInput(
                    "该设备下已挂接机内子板，不能再转为其他设备的子板".into(),
                ));
            }
            let host_group = validate_companion_host(&tx, host_id)?;
            group_id = host_group;
            jump_device_id = Some(host_id.clone());
            is_jump_host = false;
        } else {
            if kind == "local" || kind == "jump" {
                let has_children: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM devices WHERE host_device_id = ?1)",
                    [id],
                    |r| r.get(0),
                )?;
                if has_children {
                    return Err(AppError::InvalidInput(
                        "该设备下已挂接机内子板，请先解除子板归属后再更改设备类型".into(),
                    ));
                }
            }
            if jump_device_id.as_deref() == Some(id) {
                return Err(AppError::InvalidInput("跳板机不能指向自身".into()));
            }
            if let Some(ref next_jump) = jump_device_id {
                ensure_jump_target_is_not_companion(&tx, next_jump)?;
                ensure_no_jump_cycle(&tx, id, next_jump)?;
            }
        }

        tx.execute(
            "UPDATE devices SET
                name = ?1, short_code = ?2, kind = ?3, group_id = ?4, favorite = ?5,
                host = ?6, port = ?7, username = ?8, auth_type = ?9, key_path = ?10,
                jump_device_id = ?11, is_jump_host = ?12, host_device_id = ?13, board_role = ?14,
                log_root = ?15, default_dir = ?16, term_init_cmd = ?17, term_auto_cd_default = ?18,
                term_reinit_on_reconnect = ?19, web_port = ?20, notes = ?21, sort_order = ?22, updated_at = ?23
             WHERE id = ?24",
            params![
                name,
                short_code,
                kind,
                group_id,
                i64::from(favorite),
                host,
                i64::from(port),
                username,
                auth_type,
                key_path,
                jump_device_id,
                i64::from(is_jump_host),
                host_device_id,
                board_role,
                log_root,
                default_dir,
                term_init_cmd,
                i64::from(term_auto_cd_default),
                i64::from(term_reinit_on_reconnect),
                web_port.map(i64::from),
                notes,
                sort_order,
                now,
                id,
            ],
        )?;

        // Moving a host device across groups cascades cleanly to all its companion boards
        if host_device_id.is_none() && group_id != existing.group_id {
            tx.execute(
                "UPDATE devices SET group_id = ?1, updated_at = ?2 WHERE host_device_id = ?3",
                params![group_id, now, id],
            )?;
        }

        if input.clear_secret.unwrap_or(false) {
            tx.execute(
                "DELETE FROM device_secrets WHERE secret_key IN (?1, ?2)",
                params![
                    device_secret_key(id, "password"),
                    device_secret_key(id, "passphrase")
                ],
            )?;
        }
        if let Some(ref pw) = input.password {
            if !pw.is_empty() {
                self.set_secret_locked(&tx, &device_secret_key(id, "password"), "password", pw)?;
            }
        }
        if let Some(ref pp) = input.passphrase {
            if !pp.is_empty() {
                self.set_secret_locked(
                    &tx,
                    &device_secret_key(id, "passphrase"),
                    "passphrase",
                    pp,
                )?;
            }
        }

        // Keep active route row (if any) mirrored with top-level connection edits
        if host_device_id.is_none() {
            if let Some(active_route_id) = tx
                .query_row(
                    "SELECT id FROM device_routes WHERE device_id = ?1 AND is_active = 1 LIMIT 1",
                    [id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                tx.execute(
                    "UPDATE device_routes SET
                        host = ?1, port = ?2, username = ?3, auth_type = ?4, key_path = ?5, jump_device_id = ?6
                     WHERE id = ?7",
                    params![
                        host,
                        i64::from(port),
                        username,
                        auth_type,
                        key_path,
                        jump_device_id,
                        active_route_id,
                    ],
                )?;
                if input.clear_secret.unwrap_or(false) {
                    tx.execute(
                        "DELETE FROM device_secrets WHERE secret_key = ?1",
                        [route_secret_key(&active_route_id, "password")],
                    )?;
                } else if let Some(ref pw) = input.password {
                    if !pw.is_empty() {
                        self.set_secret_locked(
                            &tx,
                            &route_secret_key(&active_route_id, "password"),
                            "password",
                            pw,
                        )?;
                    }
                }
            }
        }

        tx.commit()?;
        self.get_device_locked(&conn, id)
    }

    pub fn delete_device(&self, id: &str) -> AppResult<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM device_secrets WHERE secret_key LIKE ?1",
            [format!("device:{id}:%")],
        )?;
        tx.execute(
            "DELETE FROM terminal_snippets WHERE scope_type = 'device' AND scope_id = ?1",
            [id],
        )?;
        let deleted = tx.execute("DELETE FROM devices WHERE id = ?1", [id])?;
        if deleted == 0 {
            return Err(AppError::NotFound(format!("设备 {id} 不存在")));
        }
        tx.commit()?;
        Ok(())
    }

    /// Atomically persists drag-and-drop device ordering and cross-group moves.
    pub fn reorder_devices(&self, items: &[DeviceOrderItem]) -> AppResult<Vec<DeviceRecord>> {
        let mut conn = self.lock_conn()?;
        let now = chrono::Utc::now().to_rfc3339();
        let tx = conn.transaction()?;
        for item in items {
            tx.execute(
                "UPDATE devices SET group_id = ?1, sort_order = ?2, updated_at = ?3 WHERE id = ?4",
                params![item.group_id, item.sort_order, now, item.id],
            )?;
        }
        // Keep companion boards locked to their host device's group
        tx.execute(
            "UPDATE devices
             SET group_id = (SELECT h.group_id FROM devices h WHERE h.id = devices.host_device_id),
                 updated_at = ?1
             WHERE host_device_id IS NOT NULL
               AND EXISTS (SELECT 1 FROM devices h WHERE h.id = devices.host_device_id)",
            [&now],
        )?;
        tx.commit()?;
        drop(conn);
        self.list_devices()
    }

    pub fn upsert_route(&self, input: UpsertRouteInput) -> AppResult<DeviceRecord> {
        let mut conn = self.lock_conn()?;
        let device = self.get_device_locked(&conn, &input.device_id)?;
        if device.host_device_id.is_some() {
            return Err(AppError::InvalidInput(
                "机内子板跟随宿主外部连接方案，无需单独配置多链路".into(),
            ));
        }
        let is_new = input.id.is_none();
        let route_id = input
            .id
            .unwrap_or_else(|| format!("rt-{}", Uuid::new_v4().simple()));
        let auth_type = input.auth_type.unwrap_or_else(|| "password".into());
        validate_auth_type(&auth_type)?;

        if input.jump_device_id.as_deref() == Some(input.device_id.as_str()) {
            return Err(AppError::InvalidInput("跳板机不能指向自身".into()));
        }

        let tx = conn.transaction()?;
        if let Some(ref jump_id) = input.jump_device_id {
            ensure_jump_target_is_not_companion(&tx, jump_id)?;
            ensure_no_jump_cycle(&tx, &input.device_id, jump_id)?;
        }

        let is_active = input.is_active.unwrap_or(false);
        let username = input.username.unwrap_or_default();
        let key_path = input.key_path.unwrap_or_default();

        // When adding the very first alternate route to a device, snapshot its original primary
        // connection as "主链路" so switching to the backup route never loses the original IP/jump.
        if is_new && device.routes.is_empty() && !device.host.trim().is_empty() {
            let primary_id = format!("rt-{}", Uuid::new_v4().simple());
            let primary_label = if device.jump_device_id.is_some() {
                "主链路（跳板）"
            } else {
                "主链路（直连）"
            };
            tx.execute(
                "INSERT INTO device_routes (
                    id, device_id, name, host, port, username, auth_type, key_path, jump_device_id, is_active, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0)",
                params![
                    primary_id,
                    input.device_id,
                    primary_label,
                    device.host,
                    i64::from(device.port),
                    device.username,
                    device.auth_type,
                    device.key_path,
                    device.jump_device_id,
                    i64::from(!is_active),
                ],
            )?;
            if let Some(existing_pw) =
                self.get_secret_locked(&tx, &device_secret_key(&input.device_id, "password"))?
            {
                self.set_secret_locked(
                    &tx,
                    &route_secret_key(&primary_id, "password"),
                    "password",
                    &existing_pw,
                )?;
            }
        }

        let next_order: i32 = tx.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM device_routes WHERE device_id = ?1",
            [&input.device_id],
            |r| r.get(0),
        )?;

        if is_active {
            tx.execute(
                "UPDATE device_routes SET is_active = 0 WHERE device_id = ?1",
                [&input.device_id],
            )?;
        }
        tx.execute(
            "INSERT INTO device_routes (
                id, device_id, name, host, port, username, auth_type, key_path, jump_device_id, is_active, sort_order
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                host = excluded.host,
                port = excluded.port,
                username = excluded.username,
                auth_type = excluded.auth_type,
                key_path = excluded.key_path,
                jump_device_id = excluded.jump_device_id,
                is_active = excluded.is_active",
            params![
                route_id,
                input.device_id,
                input.name.trim(),
                input.host.trim(),
                i64::from(input.port.unwrap_or(22)),
                username.trim(),
                auth_type,
                key_path.trim(),
                input.jump_device_id,
                i64::from(is_active),
                next_order,
            ],
        )?;
        if let Some(pw) = input.password.filter(|s| !s.is_empty()) {
            self.set_secret_locked(&tx, &route_secret_key(&route_id, "password"), "password", &pw)?;
        }
        if is_active {
            // Mirror active route onto top-level device connection fields for seamless reads
            tx.execute(
                "UPDATE devices SET host = ?1, port = ?2, username = ?3, auth_type = ?4, key_path = ?5, jump_device_id = ?6, updated_at = ?7 WHERE id = ?8",
                params![
                    input.host.trim(),
                    i64::from(input.port.unwrap_or(22)),
                    username.trim(),
                    auth_type,
                    key_path.trim(),
                    input.jump_device_id,
                    chrono::Utc::now().to_rfc3339(),
                    input.device_id,
                ],
            )?;
        }
        tx.commit()?;
        self.get_device_locked(&conn, &input.device_id)
    }

    pub fn delete_route(&self, device_id: &str, route_id: &str) -> AppResult<(DeviceRecord, bool)> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let was_active: Option<i64> = tx
            .query_row(
                "SELECT is_active FROM device_routes WHERE id = ?1 AND device_id = ?2",
                params![route_id, device_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(was_active) = was_active else {
            return Err(AppError::NotFound("目标连接链路不存在".into()));
        };

        tx.execute(
            "DELETE FROM device_routes WHERE id = ?1 AND device_id = ?2",
            params![route_id, device_id],
        )?;
        tx.execute(
            "DELETE FROM device_secrets WHERE secret_key LIKE ?1",
            [format!("route:{route_id}:%")],
        )?;

        let mut switched_active = false;
        if was_active != 0 {
            if let Some((next_id, host, port, username, auth_type, key_path, jump_device_id)) = tx
                .query_row(
                    "SELECT id, host, port, username, auth_type, key_path, jump_device_id
                     FROM device_routes WHERE device_id = ?1 ORDER BY sort_order ASC, id ASC LIMIT 1",
                    [device_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, Option<String>>(6)?,
                        ))
                    },
                )
                .optional()?
            {
                tx.execute(
                    "UPDATE device_routes SET is_active = 1 WHERE id = ?1",
                    [&next_id],
                )?;
                tx.execute(
                    "UPDATE devices SET host = ?1, port = ?2, username = ?3, auth_type = ?4, key_path = ?5, jump_device_id = ?6, updated_at = ?7 WHERE id = ?8",
                    params![
                        host,
                        port,
                        username,
                        auth_type,
                        key_path,
                        jump_device_id,
                        chrono::Utc::now().to_rfc3339(),
                        device_id,
                    ],
                )?;
                switched_active = true;
            }
        }
        tx.commit()?;
        Ok((self.get_device_locked(&conn, device_id)?, switched_active))
    }

    pub fn activate_route(&self, device_id: &str, route_id: &str) -> AppResult<DeviceRecord> {
        let mut conn = self.lock_conn()?;
        let existing = self.get_device_locked(&conn, device_id)?;
        if existing.host_device_id.is_some() {
            return Err(AppError::InvalidInput(
                "机内子板跟随宿主外部连接方案，请在宿主设备上切换链路".into(),
            ));
        }
        let tx = conn.transaction()?;
        let route: (String, i64, String, String, String, Option<String>) = tx
            .query_row(
                "SELECT host, port, username, auth_type, key_path, jump_device_id
                 FROM device_routes WHERE id = ?1 AND device_id = ?2",
                params![route_id, device_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()?
            .ok_or_else(|| AppError::NotFound("目标连接链路不存在".into()))?;

        tx.execute(
            "UPDATE device_routes SET is_active = CASE WHEN id = ?1 THEN 1 ELSE 0 END WHERE device_id = ?2",
            params![route_id, device_id],
        )?;
        tx.execute(
            "UPDATE devices SET host = ?1, port = ?2, username = ?3, auth_type = ?4, key_path = ?5, jump_device_id = ?6, updated_at = ?7 WHERE id = ?8",
            params![
                route.0,
                route.1,
                route.2,
                route.3,
                route.4,
                route.5,
                chrono::Utc::now().to_rfc3339(),
                device_id,
            ],
        )?;
        tx.commit()?;
        self.get_device_locked(&conn, device_id)
    }

    pub fn get_device_secret(&self, device_id: &str, secret_kind: &str) -> AppResult<Option<String>> {
        let conn = self.lock_conn()?;
        // First check if an active route has its own override secret
        if let Some(active_route_id) = conn
            .query_row(
                "SELECT id FROM device_routes WHERE device_id = ?1 AND is_active = 1 LIMIT 1",
                [device_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            if let Some(val) =
                self.get_secret_locked(&conn, &route_secret_key(&active_route_id, secret_kind))?
            {
                return Ok(Some(val));
            }
        }
        self.get_secret_locked(&conn, &device_secret_key(device_id, secret_kind))
    }

    fn list_all_routes_locked(
        &self,
        conn: &Connection,
        secret_keys: &HashSet<String>,
    ) -> AppResult<Vec<DeviceRoute>> {
        let mut stmt = conn.prepare(
            "SELECT id, device_id, name, host, port, username, auth_type, key_path, jump_device_id, is_active, sort_order
             FROM device_routes
             ORDER BY is_active DESC, sort_order ASC, name ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let has_secret = secret_keys.contains(&route_secret_key(&id, "password"));
                Ok(DeviceRoute {
                    id,
                    device_id: row.get(1)?,
                    name: row.get(2)?,
                    host: row.get(3)?,
                    port: row.get::<_, i64>(4)? as u16,
                    username: row.get(5)?,
                    auth_type: row.get(6)?,
                    key_path: row.get(7)?,
                    jump_device_id: row.get(8)?,
                    is_active: row.get::<_, i64>(9)? != 0,
                    sort_order: row.get(10)?,
                    has_secret,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

fn validate_kind(kind: &str) -> AppResult<()> {
    if matches!(kind, "edge" | "server" | "jump" | "local") {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!("不支持的设备类型: {kind}")))
    }
}

fn validate_auth_type(auth_type: &str) -> AppResult<()> {
    if matches!(auth_type, "none" | "password" | "key") {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!("不支持的认证方式: {auth_type}")))
    }
}

fn validate_companion_host(conn: &Connection, host_id: &str) -> AppResult<String> {
    let row: Option<(String, String, Option<String>)> = conn
        .query_row(
            "SELECT kind, group_id, host_device_id FROM devices WHERE id = ?1",
            [host_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((host_kind, host_group, host_parent)) = row else {
        return Err(AppError::NotFound("目标宿主设备不存在".into()));
    };
    if host_kind == "local" {
        return Err(AppError::InvalidInput("本机设备不能挂接机内子板".into()));
    }
    if host_kind == "jump" {
        return Err(AppError::InvalidInput(
            "跳板机类型不支持挂接机内子板，请先将设备类型改为远端设备".into(),
        ));
    }
    if host_parent.is_some() {
        return Err(AppError::InvalidInput(
            "该设备本身已是机内子板，不能再挂接下级子板".into(),
        ));
    }
    Ok(host_group)
}

fn ensure_jump_target_is_not_companion(conn: &Connection, jump_id: &str) -> AppResult<()> {
    let host_parent: Option<Option<String>> = conn
        .query_row(
            "SELECT host_device_id FROM devices WHERE id = ?1",
            [jump_id],
            |r| r.get(0),
        )
        .optional()?;
    if matches!(host_parent, Some(Some(_))) {
        return Err(AppError::InvalidInput(
            "机内子板不能作为外部跳板机".into(),
        ));
    }
    Ok(())
}

fn ensure_no_jump_cycle(conn: &Connection, device_id: &str, start_jump_id: &str) -> AppResult<()> {
    let mut visited = HashSet::new();
    visited.insert(device_id.to_string());
    let mut cursor = Some(start_jump_id.to_string());
    while let Some(curr) = cursor {
        if !visited.insert(curr.clone()) {
            return Err(AppError::InvalidInput("跳板机链路存在循环引用".into()));
        }
        cursor = conn
            .query_row(
                "SELECT jump_device_id FROM devices WHERE id = ?1",
                [&curr],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn device_group_safe_delete_moves_devices_to_ungrouped() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let grp = store.create_group("B2 巡检队").unwrap();
        let dev = store
            .create_device(CreateDeviceInput {
                name: "robot-b2-181".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some(grp.id.clone()),
                favorite: Some(true),
                host: "10.0.1.181".into(),
                port: Some(22),
                username: Some("erc2500".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("pw-181".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: Some(8080),
                notes: None,

                ..Default::default()
            })
            .unwrap();

        assert_eq!(dev.short_code, "181");
        assert!(dev.has_secret);
        assert_eq!(
            store.get_device_secret(&dev.id, "password").unwrap().as_deref(),
            Some("pw-181")
        );

        let moved = store.delete_group(&grp.id).unwrap();
        assert_eq!(moved, 1);

        let reloaded = store.get_device(&dev.id).unwrap();
        assert_eq!(reloaded.group_id, "ungrouped");
    }

    #[test]
    fn detects_jump_host_cycle() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let a = store
            .create_device(CreateDeviceInput {
                name: "jump-a".into(),
                short_code: None,
                kind: Some("jump".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.1".into(),
                port: None,
                username: Some("ops".into()),
                auth_type: Some("key".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: Some(true),
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let b = store
            .create_device(CreateDeviceInput {
                name: "jump-b".into(),
                short_code: None,
                kind: Some("jump".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.2".into(),
                port: None,
                username: Some("ops".into()),
                auth_type: Some("key".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: Some(a.id.clone()),
                is_jump_host: Some(true),
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let err = store
            .update_device(
                &a.id,
                UpdateDeviceInput {
                    jump_device_id: Some(Some(b.id.clone())),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert_eq!(err.code(), "INVALID_INPUT");
    }

    #[test]
    fn route_activation_updates_device_and_prefers_route_secret() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let dev = store
            .create_device(CreateDeviceInput {
                name: "robot-01".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "192.168.1.10".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("direct-pw".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let updated = store
            .upsert_route(UpsertRouteInput {
                id: None,
                device_id: dev.id.clone(),
                name: "经跳板机".into(),
                host: "10.10.0.10".into(),
                port: Some(2222),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("jump-pw".into()),
                jump_device_id: None,
                is_active: Some(true),
            })
            .unwrap();

        assert_eq!(updated.host, "10.10.0.10");
        assert_eq!(updated.port, 2222);
        // Primary route was auto-snapshotted so switching back never loses original IP/secret
        assert_eq!(updated.routes.len(), 2);
        assert_eq!(
            store.get_device_secret(&dev.id, "password").unwrap().as_deref(),
            Some("jump-pw")
        );

        // Switching back to original primary route restores host, port, and original password
        let primary_route = updated.routes.iter().find(|r| r.host == "192.168.1.10").unwrap();
        let restored = store.activate_route(&dev.id, &primary_route.id).unwrap();
        assert_eq!(restored.host, "192.168.1.10");
        assert_eq!(restored.port, 22);
        assert_eq!(
            store.get_device_secret(&dev.id, "password").unwrap().as_deref(),
            Some("direct-pw")
        );

        // Deleting a route works cleanly
        let jump_route = restored.routes.iter().find(|r| r.host == "10.10.0.10").unwrap();
        let (after_del, switched) = store.delete_route(&dev.id, &jump_route.id).unwrap();
        assert!(!switched);
        assert_eq!(after_del.routes.len(), 1);
    }

    #[test]
    fn companion_board_guardrails_lock_topology_and_cascade_safely() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let grp_a = store.create_group("管网队").unwrap();
        let grp_b = store.create_group("巡检队").unwrap();

        let jump = store
            .create_device(CreateDeviceInput {
                name: "jump-gw".into(),
                short_code: None,
                kind: Some("jump".into()),
                group_id: Some(grp_a.id.clone()),
                favorite: None,
                host: "10.0.0.1".into(),
                port: Some(22),
                username: Some("ops".into()),
                auth_type: Some("key".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: Some(true),
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let erc = store
            .create_device(CreateDeviceInput {
                name: "B2-管网".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some(grp_a.id.clone()),
                favorite: None,
                host: "192.168.20.114".into(),
                port: Some(22),
                username: Some("erc2500".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("1".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: Some(jump.id.clone()),
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        // Companion board enforces jump_device_id = host_device_id, group_id = host.group_id, is_jump_host = false
        let unitree = store
            .create_device(CreateDeviceInput {
                name: "B2-管网 · Unitree".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some(grp_b.id.clone()), // mismatched group must be overridden to host's group
                favorite: None,
                host: "192.168.123.18".into(),
                port: Some(22),
                username: Some("unitree".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("123".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: Some(jump.id.clone()), // mismatched jump must be locked to host
                is_jump_host: Some(true),              // must be forced false
                host_device_id: Some(erc.id.clone()),
                board_role: Some("Unitree".into()),
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        assert_eq!(unitree.host_device_id.as_deref(), Some(erc.id.as_str()));
        assert_eq!(unitree.jump_device_id.as_deref(), Some(erc.id.as_str()));
        assert_eq!(unitree.group_id, grp_a.id);
        assert_eq!(unitree.board_role, "Unitree");
        assert!(!unitree.is_jump_host);

        // Guardrail 1: cannot attach a 2nd-level companion board under a companion board
        let nested_err = store
            .create_device(CreateDeviceInput {
                name: "nested-board".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "192.168.123.99".into(),
                port: Some(22),
                username: Some("root".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: Some(unitree.id.clone()),
                board_role: Some("Sub".into()),
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap_err();
        assert_eq!(nested_err.code(), "INVALID_INPUT");

        // Guardrail 1b: a host with children cannot become someone else's companion board
        let demote_err = store
            .update_device(
                &erc.id,
                UpdateDeviceInput {
                    host_device_id: Some(Some(jump.id.clone())),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert_eq!(demote_err.code(), "INVALID_INPUT");

        // Guardrail 2: companion board cannot add independent routes, nor be used as external jump host
        let route_err = store
            .upsert_route(UpsertRouteInput {
                id: None,
                device_id: unitree.id.clone(),
                name: "非法独立链路".into(),
                host: "192.168.124.18".into(),
                port: Some(22),
                username: Some("unitree".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
                jump_device_id: Some(jump.id.clone()),
                is_active: Some(true),
            })
            .unwrap_err();
        assert_eq!(route_err.code(), "INVALID_INPUT");

        let bad_jump_err = store
            .create_device(CreateDeviceInput {
                name: "ext-device".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.9.9.9".into(),
                port: Some(22),
                username: Some("root".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: Some(unitree.id.clone()),
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap_err();
        assert_eq!(bad_jump_err.code(), "INVALID_INPUT");

        // Moving host's group cascades cleanly to companion board
        store
            .update_device(
                &erc.id,
                UpdateDeviceInput {
                    group_id: Some(grp_b.id.clone()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(store.get_device(&unitree.id).unwrap().group_id, grp_b.id);

        // Editing companion board preserves locked host jump & group even if caller sends mismatched values
        let edited = store
            .update_device(
                &unitree.id,
                UpdateDeviceInput {
                    port: Some(2222),
                    jump_device_id: Some(Some(jump.id.clone())),
                    group_id: Some(grp_a.id.clone()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(edited.port, 2222);
        assert_eq!(edited.jump_device_id.as_deref(), Some(erc.id.as_str()));
        assert_eq!(edited.group_id, grp_b.id);

        // Team bundle round-trip preserves host_device_id & board_role
        let bundle = store.export_team_bundle().unwrap();
        let dst_dir = tempdir().unwrap();
        let dst = Storage::open(dst_dir.path()).unwrap();
        dst.import_team_bundle(bundle).unwrap();
        let dst_unitree = dst.get_device(&unitree.id).unwrap();
        assert_eq!(dst_unitree.host_device_id.as_deref(), Some(erc.id.as_str()));
        assert_eq!(dst_unitree.jump_device_id.as_deref(), Some(erc.id.as_str()));
        assert_eq!(dst_unitree.board_role, "Unitree");

        // Guardrail 3: deleting host cleanly detaches companion board into standalone device (ON DELETE SET NULL)
        store.delete_device(&erc.id).unwrap();
        let orphaned = store.get_device(&unitree.id).unwrap();
        assert!(orphaned.host_device_id.is_none());
        assert!(orphaned.jump_device_id.is_none());
        assert_eq!(orphaned.port, 2222);
    }

    #[test]
    fn username_scoped_default_dirs_and_path_adaptation() {
        assert_eq!(
            default_log_root_for_user("edge", "unitree"),
            "/home/unitree/workspace/logs"
        );
        assert_eq!(
            default_work_dir_for_user("edge", "unitree"),
            "/home/unitree/workspace"
        );
        assert_eq!(
            default_log_root_for_user("edge", "erc2500"),
            "/home/erc2500/workspace/logs"
        );
        assert_eq!(
            default_log_root_for_user("edge", "root"),
            "/root/workspace/logs"
        );
        assert_eq!(
            default_log_root_for_user("local", "unitree"),
            "~/workspace/logs"
        );
        assert_eq!(
            adapt_home_path_for_username("/home/erc2500/robot_ws/logs", "unitree").as_deref(),
            Some("/home/unitree/robot_ws/logs")
        );
        assert_eq!(
            adapt_home_path_for_username("/home/unitree/workspace/logs", "unitree"),
            None
        );
        assert_eq!(
            adapt_home_path_for_username("/var/log/robot", "unitree"),
            None
        );

        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();
        let unitree = store
            .create_device(CreateDeviceInput {
                name: "Unitree-Board".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "192.168.123.18".into(),
                port: Some(22),
                username: Some("unitree".into()),
                auth_type: Some("password".into()),
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                key_path: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();
        assert_eq!(unitree.log_root, "/home/unitree/workspace/logs");
        assert_eq!(unitree.default_dir, "/home/unitree/workspace");
    }
}
