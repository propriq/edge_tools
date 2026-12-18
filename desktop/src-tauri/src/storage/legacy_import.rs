use crate::error::AppResult;
use crate::storage::db::{device_secret_key, route_secret_key, Storage};
use crate::storage::models::{CreateDeviceInput, LegacyImportReport, UpdateDeviceInput, UpsertRouteInput};
use crate::storage::secrets::SecretVault;
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const PREF_LEGACY_IMPORTED: &str = "legacy_db_imported_v1";
const PREF_LEGACY_SECRETS_BACKFILLED: &str = "legacy_secrets_backfilled_v2";

struct LegacyDeviceRow {
    id: i64,
    name: String,
    kind: String,
    host: String,
    port: u16,
    username: String,
    auth_type: String,
    jump_device_id: Option<i64>,
    is_jump_host: bool,
    group_device_id: Option<i64>,
    connection_name: String,
}

/// Automatically imports devices, routes, workspaces, and encrypted secrets from the legacy
/// Python `edge_tools.db` on first launch of v2. Read-only against the legacy DB so the
/// original file is never modified or corrupted.
pub fn import_legacy_if_present(
    storage: &Storage,
    data_dir: &Path,
) -> AppResult<LegacyImportReport> {
    let legacy_path = data_dir.join("edge_tools.db");
    if !legacy_path.exists() {
        return Ok(LegacyImportReport {
            imported_devices: 0,
            imported_routes: 0,
            imported_secrets: 0,
            imported_bookmarks: 0,
            skipped: true,
            message: "未发现旧版数据库".into(),
        });
    }

    if storage.get_pref_raw(PREF_LEGACY_IMPORTED)?.is_some() {
        // One-time automatic backfill for early v2 installs whose first migration missed
        // v1 local-mode plaintext passwords or inherited `~/workspace/logs` as `default_dir`.
        if storage.get_pref_raw(PREF_LEGACY_SECRETS_BACKFILLED)?.is_none() {
            let report = backfill_legacy_secrets_from_path(storage, &legacy_path, None)?;
            let now = chrono::Utc::now().to_rfc3339();
            storage.set_pref_raw(PREF_LEGACY_SECRETS_BACKFILLED, &serde_json::to_string(&now)?)?;
            return Ok(report);
        }
        return Ok(LegacyImportReport {
            imported_devices: 0,
            imported_routes: 0,
            imported_secrets: 0,
            imported_bookmarks: 0,
            skipped: true,
            message: "已完成过旧版数据迁移".into(),
        });
    }

    let report = import_from_legacy_path(storage, &legacy_path, None)?;
    let now = chrono::Utc::now().to_rfc3339();
    storage.set_pref_raw(PREF_LEGACY_IMPORTED, &serde_json::to_string(&now)?)?;
    storage.set_pref_raw(PREF_LEGACY_SECRETS_BACKFILLED, &serde_json::to_string(&now)?)?;
    Ok(report)
}

/// Safely backfills missing v1 passwords/key_paths (never overwriting credentials already saved in v2)
/// and fixes any migrated device whose `default_dir` ended up pointing into `/logs`.
pub fn backfill_legacy_secrets_from_path(
    storage: &Storage,
    legacy_path: &Path,
    session_secret: Option<&str>,
) -> AppResult<LegacyImportReport> {
    let legacy_conn = Connection::open_with_flags(
        legacy_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    if read_table_columns(&legacy_conn, "devices")?.is_empty()
        || read_table_columns(&legacy_conn, "device_secrets")?.is_empty()
    {
        return Ok(LegacyImportReport {
            imported_devices: 0,
            imported_routes: 0,
            imported_secrets: 0,
            imported_bookmarks: 0,
            skipped: true,
            message: "旧版数据库无凭据可补全".into(),
        });
    }

    let mut legacy_secrets: HashMap<String, (String, String)> = HashMap::new();
    {
        let mut stmt = legacy_conn.prepare(
            "SELECT d.name, ds.secret_type, ds.encrypted_payload
             FROM devices d
             JOIN device_secrets ds ON ds.device_id = d.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for (name, stype, payload) in rows.flatten() {
            legacy_secrets.insert(name, (stype, payload));
        }
    }

    let mut backfilled = 0usize;
    for dev in storage.list_devices()? {
        // Fix migrated default_dir accidentally set to `.../logs`
        if dev.notes == "从旧版自动迁移" && dev.default_dir.trim_end_matches('/').ends_with("/logs") {
            let trimmed = dev.default_dir.trim_end_matches('/');
            let parent = trimmed.strip_suffix("/logs").unwrap_or("~/workspace");
            let next_dir = if parent.is_empty() { "~/workspace" } else { parent };
            let _ = storage.update_device(
                &dev.id,
                UpdateDeviceInput {
                    default_dir: Some(next_dir.to_string()),
                    ..Default::default()
                },
            );
        }

        if dev.has_secret {
            continue;
        }
        let Some((sec_type, raw)) = legacy_secrets.get(&dev.name) else {
            continue;
        };
        let Ok(plain) = SecretVault::decrypt_legacy(raw, session_secret) else {
            continue;
        };
        if plain.is_empty() {
            continue;
        }
        if sec_type == "key" || dev.auth_type == "key" {
            if dev.key_path.is_empty() {
                let _ = storage.update_device(
                    &dev.id,
                    UpdateDeviceInput {
                        key_path: Some(plain),
                        ..Default::default()
                    },
                );
                backfilled += 1;
            }
        } else {
            let _ = storage.set_raw_secret(
                &device_secret_key(&dev.id, "password"),
                "password",
                &plain,
            );
            // Also backfill active route if it shares the device without its own secret
            for r in &dev.routes {
                if r.is_active && !r.has_secret {
                    let _ = storage.set_raw_secret(
                        &route_secret_key(&r.id, "password"),
                        "password",
                        &plain,
                    );
                }
            }
            backfilled += 1;
        }
    }

    Ok(LegacyImportReport {
        imported_devices: 0,
        imported_routes: 0,
        imported_secrets: backfilled,
        imported_bookmarks: 0,
        skipped: backfilled == 0,
        message: if backfilled > 0 {
            format!("已从旧版自动补齐 {backfilled} 台设备的登录凭据")
        } else {
            "旧版凭据均已就绪".into()
        },
    })
}

pub fn import_from_legacy_path(
    storage: &Storage,
    legacy_path: &Path,
    session_secret: Option<&str>,
) -> AppResult<LegacyImportReport> {
    let legacy_conn = Connection::open_with_flags(
        legacy_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;

    let columns = read_table_columns(&legacy_conn, "devices")?;
    if columns.is_empty() {
        return Ok(LegacyImportReport {
            imported_devices: 0,
            imported_routes: 0,
            imported_secrets: 0,
            imported_bookmarks: 0,
            skipped: true,
            message: "旧版数据库中无 devices 表".into(),
        });
    }

    let has_jump = columns.contains("jump_device_id");
    let has_is_jump = columns.contains("is_jump_host");
    let has_group_dev = columns.contains("group_device_id");
    let has_conn_name = columns.contains("connection_name");

    let sql = format!(
        "SELECT id, name, type, host, port, username, auth_type, {}, {}, {}, {} FROM devices ORDER BY id ASC",
        if has_jump { "jump_device_id" } else { "NULL" },
        if has_is_jump { "is_jump_host" } else { "0" },
        if has_group_dev { "group_device_id" } else { "NULL" },
        if has_conn_name { "connection_name" } else { "''" },
    );

    let mut stmt = legacy_conn.prepare(&sql)?;
    let legacy_devices = stmt
        .query_map([], |row| {
            Ok(LegacyDeviceRow {
                id: row.get(0)?,
                name: row.get(1)?,
                kind: row.get(2)?,
                host: row.get(3)?,
                port: row.get::<_, i64>(4).unwrap_or(22).clamp(1, 65535) as u16,
                username: row.get(5)?,
                auth_type: row.get(6)?,
                jump_device_id: row.get(7)?,
                is_jump_host: row.get::<_, i64>(8).unwrap_or(0) != 0,
                group_device_id: row.get(9)?,
                connection_name: row.get::<_, String>(10).unwrap_or_default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // Read legacy encrypted secrets
    let mut legacy_secrets: HashMap<i64, (String, String)> = HashMap::new();
    if !read_table_columns(&legacy_conn, "device_secrets")?.is_empty() {
        let mut sstmt = legacy_conn
            .prepare("SELECT device_id, secret_type, encrypted_payload FROM device_secrets")?;
        let rows = sstmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for row in rows.flatten() {
            legacy_secrets.insert(row.0, (row.1, row.2));
        }
    }

    // Read legacy workspaces (root_path per device)
    let mut legacy_workspaces: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    if !read_table_columns(&legacy_conn, "workspaces")?.is_empty() {
        let mut wstmt = legacy_conn.prepare(
            "SELECT device_id, name, root_path FROM workspaces ORDER BY sort_order ASC, id ASC",
        )?;
        let rows = wstmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for (dev_id, ws_name, root_path) in rows.flatten() {
            legacy_workspaces
                .entry(dev_id)
                .or_default()
                .push((ws_name, root_path));
        }
    }

    let existing_by_name: HashMap<String, (String, bool)> = storage
        .list_devices()?
        .into_iter()
        .map(|d| (d.name, (d.id, d.has_secret)))
        .collect();

    // Primary devices vs secondary routes (legacy `group_device_id` linked alternate connections)
    let mut primary_rows = Vec::new();
    let mut route_rows = Vec::new();
    for row in legacy_devices {
        if row.group_device_id.is_some() && row.group_device_id != Some(row.id) {
            route_rows.push(row);
        } else {
            primary_rows.push(row);
        }
    }

    // Infer jump-host flag for any device referenced as jump_device_id (handles older v1 schemas)
    let referenced_jumps: HashSet<i64> = primary_rows
        .iter()
        .chain(route_rows.iter())
        .filter_map(|r| r.jump_device_id)
        .collect();

    let mut legacy_to_v2_id: HashMap<i64, String> = HashMap::new();
    let mut imported_devices = 0usize;
    let mut imported_routes = 0usize;
    let mut imported_secrets = 0usize;
    let mut imported_bookmarks = 0usize;

    // Pass 1: create primary devices (or backfill missing secrets on existing devices)
    for row in &primary_rows {
        if let Some((existing_id, has_secret)) = existing_by_name.get(&row.name) {
            legacy_to_v2_id.insert(row.id, existing_id.clone());
            if !has_secret {
                if let Some((sec_type, enc)) = legacy_secrets.get(&row.id) {
                    if let Ok(plain) = SecretVault::decrypt_legacy(enc, session_secret) {
                        if !plain.is_empty() && sec_type != "key" && row.auth_type != "key" {
                            let _ = storage.set_raw_secret(
                                &device_secret_key(existing_id, "password"),
                                "password",
                                &plain,
                            );
                            imported_secrets += 1;
                        }
                    }
                }
            }
            continue;
        }
        let is_jump = row.is_jump_host || referenced_jumps.contains(&row.id);
        let v2_kind = if row.kind == "local" {
            "local"
        } else if is_jump {
            "jump"
        } else {
            "edge"
        };

        let workspaces = legacy_workspaces.get(&row.id);
        let raw_dir = workspaces
            .and_then(|list| list.first())
            .map(|(_, path)| path.clone())
            .unwrap_or_else(|| "~/workspace".into());
        let (default_dir, log_root) = if raw_dir.trim_end_matches('/').ends_with("/logs") {
            let trimmed = raw_dir.trim_end_matches('/');
            let parent = trimmed.strip_suffix("/logs").unwrap_or("~/workspace");
            let ws_dir = if parent.is_empty() {
                "~/workspace".to_string()
            } else {
                parent.to_string()
            };
            (ws_dir, trimmed.to_string())
        } else {
            let log_dir = format!("{}/logs", raw_dir.trim_end_matches('/'));
            (raw_dir, log_dir)
        };

        let (password, key_path) = match legacy_secrets.get(&row.id) {
            Some((sec_type, enc)) => match SecretVault::decrypt_legacy(enc, session_secret) {
                Ok(plain) => {
                    imported_secrets += 1;
                    if sec_type == "key" || row.auth_type == "key" {
                        (None, Some(plain))
                    } else {
                        (Some(plain), None)
                    }
                }
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let Ok(created) = storage.create_device(CreateDeviceInput {
            name: row.name.clone(),
            short_code: None,
            kind: Some(v2_kind.into()),
            group_id: Some("ungrouped".into()),
            favorite: Some(false),
            host: row.host.clone(),
            port: Some(row.port),
            username: Some(row.username.clone()),
            auth_type: Some(row.auth_type.clone()),
            key_path,
            password,
            passphrase: None,
            copy_secret_from_device_id: None,
            jump_device_id: None,
            is_jump_host: Some(is_jump),
            host_device_id: None,
            board_role: None,
            log_root: Some(log_root),
            default_dir: Some(default_dir),
            web_port: None,
            notes: Some("从旧版自动迁移".into()),
            ..Default::default()
        }) else {
            continue;
        };
        legacy_to_v2_id.insert(row.id, created.id.clone());
        imported_devices += 1;

        // Only register genuinely custom remote workspace paths as bookmarks (skip standard defaults)
        if let Some(ws_list) = workspaces {
            for (ws_name, root_path) in ws_list {
                let norm = root_path.trim().trim_end_matches('/');
                if norm.is_empty()
                    || norm == "~"
                    || norm == "~/workspace"
                    || norm == "~/workspace/logs"
                {
                    continue;
                }
                if storage
                    .upsert_bookmark(None, "remote", ws_name, root_path, root_path.contains("log"))
                    .is_ok()
                {
                    imported_bookmarks += 1;
                }
            }
        }
    }

    // Pass 2: restore jump_device_id relationships
    for row in &primary_rows {
        if let (Some(v2_id), Some(legacy_jump)) = (legacy_to_v2_id.get(&row.id), row.jump_device_id)
        {
            if let Some(v2_jump) = legacy_to_v2_id.get(&legacy_jump) {
                let _ = storage.update_device(
                    v2_id,
                    UpdateDeviceInput {
                        jump_device_id: Some(Some(v2_jump.clone())),
                        ..Default::default()
                    },
                );
            }
        }
    }

    // Pass 3: attach secondary legacy connections as DeviceRoutes
    for row in &route_rows {
        let Some(parent_legacy_id) = row.group_device_id else {
            continue;
        };
        let Some(parent_v2_id) = legacy_to_v2_id.get(&parent_legacy_id) else {
            continue;
        };
        let jump_v2 = row
            .jump_device_id
            .and_then(|jid| legacy_to_v2_id.get(&jid).cloned());

        let (password, key_path) = match legacy_secrets.get(&row.id) {
            Some((sec_type, enc)) => match SecretVault::decrypt_legacy(enc, session_secret) {
                Ok(plain) => {
                    imported_secrets += 1;
                    if sec_type == "key" || row.auth_type == "key" {
                        (None, Some(plain))
                    } else {
                        (Some(plain), None)
                    }
                }
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let route_label = if !row.connection_name.trim().is_empty() {
            row.connection_name.clone()
        } else if jump_v2.is_some() {
            "经跳板机".into()
        } else {
            row.name.clone()
        };

        if let Ok(updated) = storage.upsert_route(UpsertRouteInput {
            id: None,
            device_id: parent_v2_id.clone(),
            name: route_label,
            host: row.host.clone(),
            port: Some(row.port),
            username: Some(row.username.clone()),
            auth_type: Some(row.auth_type.clone()),
            key_path,
            password: None,
            jump_device_id: jump_v2,
            is_active: Some(false),
        }) {
            if let (Some(pw), Some(route)) = (password, updated.routes.last()) {
                let _ = storage.set_raw_secret(
                    &route_secret_key(&route.id, "password"),
                    "password",
                    &pw,
                );
            }
            imported_routes += 1;
        }
    }

    // Keep compiler happy about helper reuse if needed later
    let _ = device_secret_key;

    Ok(LegacyImportReport {
        imported_devices,
        imported_routes,
        imported_secrets,
        imported_bookmarks,
        skipped: false,
        message: format!(
            "已从旧版导入 {imported_devices} 台设备、{imported_routes} 条备用链路、{imported_secrets} 条凭据"
        ),
    })
}

fn read_table_columns(conn: &Connection, table: &str) -> AppResult<HashSet<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(cols)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn imports_legacy_devices_jump_hosts_routes_and_fernet_secrets() {
        let dir = tempdir().unwrap();
        let legacy_path = dir.path().join("edge_tools.db");
        let legacy = Connection::open(&legacy_path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE devices (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   name TEXT NOT NULL UNIQUE,
                   type TEXT NOT NULL,
                   host TEXT NOT NULL DEFAULT '',
                   port INTEGER NOT NULL DEFAULT 22,
                   username TEXT NOT NULL DEFAULT '',
                   auth_type TEXT NOT NULL DEFAULT 'none',
                   jump_device_id INTEGER DEFAULT NULL,
                   is_jump_host INTEGER NOT NULL DEFAULT 0,
                   group_device_id INTEGER DEFAULT NULL,
                   connection_name TEXT NOT NULL DEFAULT ''
                 );
                 CREATE TABLE device_secrets (
                   device_id INTEGER PRIMARY KEY,
                   secret_type TEXT NOT NULL,
                   encrypted_payload TEXT NOT NULL
                 );
                 CREATE TABLE workspaces (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   device_id INTEGER NOT NULL,
                   name TEXT NOT NULL,
                   root_path TEXT NOT NULL,
                   sort_order INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();

        legacy
            .execute(
                "INSERT INTO devices (id, name, type, host, port, username, auth_type, is_jump_host)
                 VALUES (1, 'company-jump', 'ssh', '10.10.0.5', 22, 'ops', 'password', 1)",
                [],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO devices (id, name, type, host, port, username, auth_type, jump_device_id)
                 VALUES (2, 'robot-b2-181', 'ssh', '192.168.10.181', 22, 'erc2500', 'password', 1)",
                [],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO devices (id, name, type, host, port, username, auth_type, group_device_id, connection_name)
                 VALUES (3, 'robot-b2-181-direct', 'ssh', '172.16.0.181', 22, 'erc2500', 'password', 2, '现场直连')",
                [],
            )
            .unwrap();

        let legacy_vault = SecretVault::from_passphrase("change-me").unwrap();
        legacy
            .execute(
                "INSERT INTO device_secrets (device_id, secret_type, encrypted_payload) VALUES (2, 'password', ?1)",
                [legacy_vault.encrypt("erc-pass-181")],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO workspaces (device_id, name, root_path) VALUES (2, '部署目录', '/opt/robot')",
                [],
            )
            .unwrap();
        drop(legacy);

        let store = Storage::open(dir.path()).unwrap();
        let report = import_legacy_if_present(&store, dir.path()).unwrap();
        assert!(!report.skipped);
        assert_eq!(report.imported_devices, 2);
        assert_eq!(report.imported_routes, 1);
        assert_eq!(report.imported_secrets, 1);

        let devices = store.list_devices().unwrap();
        let jump = devices.iter().find(|d| d.name == "company-jump").unwrap();
        let robot = devices.iter().find(|d| d.name == "robot-b2-181").unwrap();
        assert_eq!(robot.jump_device_id.as_deref(), Some(jump.id.as_str()));
        assert_eq!(robot.routes.len(), 2);
        assert!(robot.routes.iter().any(|r| r.name == "现场直连"));
        assert!(robot.routes.iter().any(|r| r.is_active && r.jump_device_id.as_deref() == Some(jump.id.as_str())));
        assert_eq!(
            store
                .get_device_secret(&robot.id, "password")
                .unwrap()
                .as_deref(),
            Some("erc-pass-181")
        );

        // Second call must be idempotent/skipped
        let second = import_legacy_if_present(&store, dir.path()).unwrap();
        assert!(second.skipped);
    }

    #[test]
    fn imports_v1_plaintext_secrets_and_backfills_existing_devices() {
        let dir = tempdir().unwrap();
        let legacy_path = dir.path().join("edge_tools.db");
        let legacy = Connection::open(&legacy_path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE devices (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   name TEXT NOT NULL UNIQUE,
                   type TEXT NOT NULL,
                   host TEXT NOT NULL DEFAULT '',
                   port INTEGER NOT NULL DEFAULT 22,
                   username TEXT NOT NULL DEFAULT '',
                   auth_type TEXT NOT NULL DEFAULT 'none'
                 );
                 CREATE TABLE device_secrets (
                   device_id INTEGER PRIMARY KEY,
                   secret_type TEXT NOT NULL,
                   encrypted_payload TEXT NOT NULL
                 );
                 CREATE TABLE workspaces (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   device_id INTEGER NOT NULL,
                   name TEXT NOT NULL,
                   root_path TEXT NOT NULL,
                   sort_order INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO devices (id, name, type, host, port, username, auth_type)
                 VALUES (1, 'B2-01', 'ssh', '192.168.10.10', 22, 'erc2500', 'password')",
                [],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO device_secrets (device_id, secret_type, encrypted_payload)
                 VALUES (1, 'password', 'plain-secret-1')",
                [],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO workspaces (device_id, name, root_path)
                 VALUES (1, 'logs', '~/workspace/logs')",
                [],
            )
            .unwrap();
        drop(legacy);

        // Simulate an already-migrated v2 DB that missed plaintext password and got /logs as default_dir
        let store = Storage::open(dir.path()).unwrap();
        let created = store
            .create_device(CreateDeviceInput {
                name: "B2-01".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some("ungrouped".into()),
                favorite: None,
                host: "192.168.10.10".into(),
                port: Some(22),
                username: Some("erc2500".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: Some("~/workspace/logs".into()),
                default_dir: Some("~/workspace/logs".into()),
                web_port: None,
                notes: Some("从旧版自动迁移".into()),
                ..Default::default()
            })
            .unwrap();
        store
            .set_pref_raw(PREF_LEGACY_IMPORTED, "\"2026-11-25T00:00:00Z\"")
            .unwrap();

        let report = import_legacy_if_present(&store, dir.path()).unwrap();
        assert!(!report.skipped);
        assert_eq!(report.imported_secrets, 1);
        assert_eq!(
            store
                .get_device_secret(&created.id, "password")
                .unwrap()
                .as_deref(),
            Some("plain-secret-1")
        );
        let updated = store.get_device(&created.id).unwrap();
        assert_eq!(updated.default_dir, "~/workspace");
    }
}
