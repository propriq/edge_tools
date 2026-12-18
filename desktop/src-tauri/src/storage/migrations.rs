use crate::error::AppResult;
use rusqlite::Connection;

const MIGRATION_001: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  short_code TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'edge' CHECK (kind IN ('edge', 'server', 'jump', 'local')),
  group_id TEXT NOT NULL DEFAULT 'ungrouped',
  favorite INTEGER NOT NULL DEFAULT 0,
  host TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL DEFAULT '',
  auth_type TEXT NOT NULL DEFAULT 'password' CHECK (auth_type IN ('none', 'password', 'key')),
  key_path TEXT NOT NULL DEFAULT '',
  jump_device_id TEXT DEFAULT NULL REFERENCES devices(id) ON DELETE SET NULL,
  is_jump_host INTEGER NOT NULL DEFAULT 0,
  log_root TEXT NOT NULL DEFAULT '~/workspace/logs',
  default_dir TEXT NOT NULL DEFAULT '~/workspace',
  web_port INTEGER DEFAULT NULL,
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_routes (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL DEFAULT '',
  auth_type TEXT NOT NULL DEFAULT 'password' CHECK (auth_type IN ('none', 'password', 'key')),
  key_path TEXT NOT NULL DEFAULT '',
  jump_device_id TEXT DEFAULT NULL REFERENCES devices(id) ON DELETE SET NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_device_routes_device ON device_routes(device_id);

CREATE TABLE IF NOT EXISTS device_secrets (
  secret_key TEXT PRIMARY KEY,
  secret_type TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('remote', 'local')),
  label TEXT NOT NULL,
  path TEXT NOT NULL,
  is_logs INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(scope, path)
);

CREATE TABLE IF NOT EXISTS terminal_snippets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  command TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS highlight_rules (
  id TEXT PRIMARY KEY,
  keyword TEXT NOT NULL,
  tone TEXT NOT NULL DEFAULT 'info' CHECK (tone IN ('err', 'warn', 'info', 'ok', 'purple')),
  enabled INTEGER NOT NULL DEFAULT 1,
  is_regex INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS app_prefs (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
"#;

const MIGRATION_002: &str = r#"
CREATE TABLE IF NOT EXISTS highlight_rules_v2 (
  id TEXT PRIMARY KEY,
  keyword TEXT NOT NULL,
  tone TEXT NOT NULL DEFAULT 'info',
  enabled INTEGER NOT NULL DEFAULT 1,
  is_regex INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO highlight_rules_v2 (id, keyword, tone, enabled, is_regex, sort_order)
SELECT id, keyword, tone, enabled, is_regex, sort_order FROM highlight_rules;

DROP TABLE highlight_rules;
ALTER TABLE highlight_rules_v2 RENAME TO highlight_rules;
"#;

const MIGRATION_003: &str = r#"
ALTER TABLE highlight_rules ADD COLUMN case_sensitive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE highlight_rules ADD COLUMN whole_word INTEGER NOT NULL DEFAULT 0;

UPDATE highlight_rules SET keyword = 'ERROR | ERR | FATAL' WHERE id = 'hl-def-err' AND keyword = 'ERROR';
UPDATE highlight_rules SET keyword = 'WARNING | WARN | WRN' WHERE id = 'hl-def-warn' AND keyword = 'WARN';
UPDATE highlight_rules SET keyword = 'INFO | INF' WHERE id = 'hl-def-info' AND keyword = 'INFO';
UPDATE highlight_rules SET keyword = 'DEBUG | DBG' WHERE id = 'hl-def-debug' AND keyword = 'DEBUG';
"#;

const MIGRATION_004: &str = r#"
CREATE TABLE IF NOT EXISTS mqtt_brokers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 1883,
  username TEXT NOT NULL DEFAULT '',
  use_tls INTEGER NOT NULL DEFAULT 0,
  via_device_ssh INTEGER NOT NULL DEFAULT 0,
  keep_alive_secs INTEGER NOT NULL DEFAULT 30,
  clean_session INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_mqtt_profiles (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  broker_id TEXT DEFAULT NULL REFERENCES mqtt_brokers(id) ON DELETE SET NULL,
  client_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_mqtt_subscriptions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  alias TEXT NOT NULL DEFAULT '',
  topic_filter TEXT NOT NULL,
  qos INTEGER NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#3b6ff0',
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_mqtt_subs_device ON device_mqtt_subscriptions(device_id, sort_order);
"#;

const MIGRATION_005: &str = r#"
ALTER TABLE devices ADD COLUMN host_device_id TEXT DEFAULT NULL REFERENCES devices(id) ON DELETE SET NULL;
ALTER TABLE devices ADD COLUMN board_role TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_devices_host_device ON devices(host_device_id);
"#;

const MIGRATION_006: &str = r#"
ALTER TABLE device_mqtt_subscriptions ADD COLUMN direction TEXT NOT NULL DEFAULT 'up';
"#;

const MIGRATION_007: &str = r#"
ALTER TABLE mqtt_brokers ADD COLUMN client_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mqtt_brokers ADD COLUMN protocol_version TEXT NOT NULL DEFAULT '3.1.1';
ALTER TABLE mqtt_brokers ADD COLUMN transport TEXT NOT NULL DEFAULT 'tcp';
ALTER TABLE mqtt_brokers ADD COLUMN ws_path TEXT NOT NULL DEFAULT '/mqtt';
ALTER TABLE mqtt_brokers ADD COLUMN tls_insecure INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mqtt_brokers ADD COLUMN ca_cert_path TEXT NOT NULL DEFAULT '';
ALTER TABLE mqtt_brokers ADD COLUMN client_cert_path TEXT NOT NULL DEFAULT '';
ALTER TABLE mqtt_brokers ADD COLUMN client_key_path TEXT NOT NULL DEFAULT '';
UPDATE mqtt_brokers SET transport = 'tls' WHERE use_tls != 0 AND transport = 'tcp';
"#;

const MIGRATION_008: &str = r#"
CREATE TABLE IF NOT EXISTS web_shortcuts (
    id TEXT PRIMARY KEY,
    device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    scheme TEXT NOT NULL DEFAULT 'http',
    host TEXT NOT NULL DEFAULT '127.0.0.1',
    port INTEGER NOT NULL DEFAULT 80,
    path TEXT NOT NULL DEFAULT '/',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_web_shortcuts_device ON web_shortcuts(device_id, sort_order);
"#;

const MIGRATION_009: &str = r#"
ALTER TABLE mqtt_brokers ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
UPDATE mqtt_brokers
   SET is_default = 1
 WHERE id = (SELECT id FROM mqtt_brokers ORDER BY created_at ASC, name ASC LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM mqtt_brokers WHERE is_default != 0);
"#;

const MIGRATION_010: &str = r#"
CREATE TABLE IF NOT EXISTS board_presets (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL DEFAULT 'root',
    log_root TEXT NOT NULL DEFAULT '',
    default_dir TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_presets_order ON board_presets(sort_order, created_at);
"#;

fn table_has_column(conn: &Connection, table: &str, column: &str) -> AppResult<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_column(conn: &Connection, table: &str, column: &str, alter_sql: &str) -> AppResult<()> {
    if !table_has_column(conn, table, column)? {
        conn.execute_batch(alter_sql)?;
    }
    Ok(())
}

fn apply_migration_011_terminal_powerup(conn: &Connection) -> AppResult<()> {
    const VERSION: &str = "011_v2_terminal_powerup";
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
        [VERSION],
        |row| row.get(0),
    )?;
    if exists {
        return Ok(());
    }

    // Idempotent column checks so dev databases that previously ran 010_v2_terminal_powerup upgrade cleanly.
    ensure_column(
        conn,
        "devices",
        "term_init_cmd",
        "ALTER TABLE devices ADD COLUMN term_init_cmd TEXT NOT NULL DEFAULT '';",
    )?;
    ensure_column(
        conn,
        "devices",
        "term_auto_cd_default",
        "ALTER TABLE devices ADD COLUMN term_auto_cd_default INTEGER NOT NULL DEFAULT 0;",
    )?;
    ensure_column(
        conn,
        "devices",
        "term_reinit_on_reconnect",
        "ALTER TABLE devices ADD COLUMN term_reinit_on_reconnect INTEGER NOT NULL DEFAULT 1;",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "scope_type",
        "ALTER TABLE terminal_snippets ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'global';",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "scope_id",
        "ALTER TABLE terminal_snippets ADD COLUMN scope_id TEXT DEFAULT NULL;",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "category",
        "ALTER TABLE terminal_snippets ADD COLUMN category TEXT NOT NULL DEFAULT '';",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "exec_mode",
        "ALTER TABLE terminal_snippets ADD COLUMN exec_mode TEXT NOT NULL DEFAULT 'run';",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "cwd",
        "ALTER TABLE terminal_snippets ADD COLUMN cwd TEXT NOT NULL DEFAULT '';",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "skip_device_init",
        "ALTER TABLE terminal_snippets ADD COLUMN skip_device_init INTEGER NOT NULL DEFAULT 0;",
    )?;
    ensure_column(
        conn,
        "terminal_snippets",
        "confirm_before_run",
        "ALTER TABLE terminal_snippets ADD COLUMN confirm_before_run INTEGER NOT NULL DEFAULT 0;",
    )?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_terminal_snippets_scope
             ON terminal_snippets(scope_type, scope_id, sort_order);",
    )?;

    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
        [VERSION, &now],
    )?;
    Ok(())
}

pub fn run_migrations(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16000;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
        [],
    )?;

    apply_once(conn, "001_v2_initial", MIGRATION_001)?;
    apply_once(conn, "002_v2_extensible_highlight_tones", MIGRATION_002)?;
    apply_once(conn, "003_v2_highlight_match_options", MIGRATION_003)?;
    apply_once(conn, "004_v2_mqtt_workbench", MIGRATION_004)?;
    apply_once(conn, "005_v2_device_board_topology", MIGRATION_005)?;
    apply_once(conn, "006_v2_mqtt_direction", MIGRATION_006)?;
    apply_once(conn, "007_v2_mqtt_broker_options", MIGRATION_007)?;
    apply_once(conn, "008_v2_web_shortcuts", MIGRATION_008)?;
    apply_once(conn, "009_v2_mqtt_default_broker", MIGRATION_009)?;
    apply_once(conn, "010_v2_board_presets", MIGRATION_010)?;
    apply_migration_011_terminal_powerup(conn)?;
    seed_defaults(conn)?;
    seed_default_highlights(conn)?;
    seed_default_board_presets(conn)?;
    Ok(())
}

pub fn seed_default_highlights(conn: &Connection) -> AppResult<()> {
    let seeded: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_prefs WHERE key = 'default_highlights_seeded')",
        [],
        |r| r.get(0),
    )?;
    if seeded {
        return Ok(());
    }

    let existing_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM highlight_rules", [], |r| r.get(0))?;
    if existing_count == 0 {
        insert_default_highlight_rules(conn)?;
    }

    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT OR REPLACE INTO app_prefs (key, value_json, updated_at) VALUES ('default_highlights_seeded', 'true', ?1)",
        [&now],
    )?;
    Ok(())
}

pub fn insert_default_highlight_rules(conn: &Connection) -> AppResult<()> {
    let defaults = [
        ("hl-def-err", "ERROR | ERR | FATAL", "err", 1, 0, 0, 0, 0),
        ("hl-def-warn", "WARNING | WARN | WRN", "warn", 1, 0, 0, 0, 1),
        ("hl-def-info", "INFO | INF", "info", 1, 0, 0, 0, 2),
        ("hl-def-debug", "DEBUG | DBG", "teal", 1, 0, 0, 0, 3),
    ];
    for (id, kw, tone, enabled, is_regex, case_sensitive, whole_word, order) in defaults {
        conn.execute(
            "INSERT OR IGNORE INTO highlight_rules
                (id, keyword, tone, enabled, is_regex, case_sensitive, whole_word, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![id, kw, tone, enabled, is_regex, case_sensitive, whole_word, order],
        )?;
    }
    Ok(())
}

pub fn seed_default_board_presets(conn: &Connection) -> AppResult<()> {
    let seeded: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_prefs WHERE key = 'default_board_presets_seeded')",
        [],
        |r| r.get(0),
    )?;
    if seeded {
        return Ok(());
    }

    let existing_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM board_presets", [], |r| r.get(0))?;
    if existing_count == 0 {
        insert_default_board_presets(conn)?;
    }

    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT OR REPLACE INTO app_prefs (key, value_json, updated_at) VALUES ('default_board_presets_seeded', 'true', ?1)",
        [&now],
    )?;
    Ok(())
}

pub fn insert_default_board_presets(conn: &Connection) -> AppResult<()> {
    let now = chrono::Utc::now().to_rfc3339();
    let mut next_order: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM board_presets",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let defaults = [
        ("bp-def-unitree", "Unitree", "192.168.123.18", 22_i64, "unitree"),
        ("bp-def-orin", "Orin", "192.168.123.161", 22_i64, "unitree"),
        ("bp-def-erc", "ERC", "192.168.123.162", 22_i64, "erc"),
    ];
    for (id, role, host, port, username) in defaults {
        let changed = conn.execute(
            "INSERT OR IGNORE INTO board_presets
                (id, role, host, port, username, log_root, default_dir, note, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '', '', '', ?6, ?7, ?7)",
            rusqlite::params![id, role, host, port, username, next_order, &now],
        )?;
        if changed > 0 {
            next_order += 1;
        }
    }
    Ok(())
}

fn apply_once(conn: &Connection, version: &str, sql: &str) -> AppResult<()> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
            [version],
            |row| row.get(0),
        )?;

    if !exists {
        conn.execute_batch(sql)?;
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
            [version, &now],
        )?;
    }
    Ok(())
}

fn seed_defaults(conn: &Connection) -> AppResult<()> {
    let now = chrono::Utc::now().to_rfc3339();

    // Always ensure the built-in ungrouped bucket exists
    conn.execute(
        "INSERT OR IGNORE INTO device_groups (id, name, sort_order, created_at) VALUES ('ungrouped', '未分组', 9999, ?1)",
        [&now],
    )?;

    // Seed starter bookmarks only once on a brand-new database
    let seeded: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM app_prefs WHERE key = 'defaults_seeded')",
        [],
        |r| r.get(0),
    )?;
    if seeded {
        return Ok(());
    }

    // Keep starter bookmarks minimal: only the primary log directory;
    // users can star/add their own remote & local directories anytime.
    conn.execute(
        "INSERT OR IGNORE INTO bookmarks (id, scope, label, path, is_logs, sort_order) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params!["bm-r-logs", "remote", "日志目录", "~/workspace/logs", 1, 0],
    )?;

    // Minimal helpful starter terminal snippets (user can edit/delete/toggle off anytime)
    let snippets = [
        ("sn-1", "看磁盘", "df -h", "查看分区可用空间", 0),
        ("sn-2", "看内存", "free -h", "查看内存占用", 1),
        ("sn-3", "看进程", "ps aux --sort=-%cpu | head -n 20", "按 CPU 排序前 20 进程", 2),
        ("sn-4", "看网络", "ip -br addr", "查看网卡与 IP", 3),
    ];
    for (id, label, cmd, desc, order) in snippets {
        conn.execute(
            "INSERT OR IGNORE INTO terminal_snippets (id, label, command, description, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, label, cmd, desc, order],
        )?;
    }

    conn.execute(
        "INSERT OR REPLACE INTO app_prefs (key, value_json, updated_at) VALUES ('defaults_seeded', 'true', ?1)",
        [&now],
    )?;

    Ok(())
}
