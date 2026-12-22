use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGroup {
    pub id: String,
    pub name: String,
    pub sort_order: i32,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRoute {
    pub id: String,
    pub device_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub key_path: String,
    pub jump_device_id: Option<String>,
    pub is_active: bool,
    pub sort_order: i32,
    pub has_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
    pub id: String,
    pub name: String,
    pub short_code: String,
    /// 'edge' | 'server' | 'jump' | 'local'
    pub kind: String,
    pub group_id: String,
    pub favorite: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// 'none' | 'password' | 'key'
    pub auth_type: String,
    pub key_path: String,
    pub jump_device_id: Option<String>,
    pub is_jump_host: bool,
    /// When set, this device is an internal companion board inside the physical enclosure of `host_device_id`.
    #[serde(default)]
    pub host_device_id: Option<String>,
    /// Concise board label shown inside the physical enclosure (e.g. "Unitree", "Orin", "ERC").
    #[serde(default)]
    pub board_role: String,
    pub log_root: String,
    pub default_dir: String,
    #[serde(default)]
    pub term_init_cmd: String,
    #[serde(default)]
    pub term_auto_cd_default: bool,
    #[serde(default = "default_true")]
    pub term_reinit_on_reconnect: bool,
    pub web_port: Option<u16>,
    pub notes: String,
    pub sort_order: i32,
    pub has_secret: bool,
    pub routes: Vec<DeviceRoute>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDeviceInput {
    pub name: String,
    pub short_code: Option<String>,
    pub kind: Option<String>,
    pub group_id: Option<String>,
    pub favorite: Option<bool>,
    pub host: String,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub auth_type: Option<String>,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
    #[serde(default)]
    pub copy_secret_from_device_id: Option<String>,
    pub jump_device_id: Option<String>,
    pub is_jump_host: Option<bool>,
    #[serde(default)]
    pub host_device_id: Option<String>,
    #[serde(default)]
    pub board_role: Option<String>,
    pub log_root: Option<String>,
    pub default_dir: Option<String>,
    #[serde(default)]
    pub term_init_cmd: Option<String>,
    #[serde(default)]
    pub term_auto_cd_default: Option<bool>,
    #[serde(default)]
    pub term_reinit_on_reconnect: Option<bool>,
    pub web_port: Option<u16>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDeviceInput {
    pub name: Option<String>,
    pub short_code: Option<String>,
    pub kind: Option<String>,
    pub group_id: Option<String>,
    pub favorite: Option<bool>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub auth_type: Option<String>,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
    pub clear_secret: Option<bool>,
    /// Use `Some(None)` to clear jump host, `None` to leave unchanged.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub jump_device_id: Option<Option<String>>,
    pub is_jump_host: Option<bool>,
    /// Use `Some(None)` to detach a companion board into a standalone device, `None` to leave unchanged.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub host_device_id: Option<Option<String>>,
    pub board_role: Option<String>,
    pub log_root: Option<String>,
    pub default_dir: Option<String>,
    pub term_init_cmd: Option<String>,
    pub term_auto_cd_default: Option<bool>,
    pub term_reinit_on_reconnect: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub web_port: Option<Option<u16>>,
    pub notes: Option<String>,
    pub sort_order: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceOrderItem {
    pub id: String,
    pub group_id: String,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertRouteInput {
    pub id: Option<String>,
    pub device_id: String,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub auth_type: Option<String>,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub jump_device_id: Option<String>,
    pub is_active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub id: String,
    /// 'remote' | 'local'
    pub scope: String,
    pub label: String,
    pub path: String,
    pub is_logs: bool,
    pub sort_order: i32,
}

fn default_snippet_scope_type() -> String {
    "global".into()
}

fn default_snippet_exec_mode() -> String {
    "run".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnippet {
    pub id: String,
    pub label: String,
    pub command: String,
    #[serde(default)]
    pub description: String,
    /// 'global' | 'group' | 'device'
    #[serde(default = "default_snippet_scope_type")]
    pub scope_type: String,
    #[serde(default)]
    pub scope_id: Option<String>,
    #[serde(default)]
    pub category: String,
    /// 'run' | 'insert' | 'new_tab' | 'split_right'
    #[serde(default = "default_snippet_exec_mode")]
    pub exec_mode: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub skip_device_init: bool,
    #[serde(default)]
    pub confirm_before_run: bool,
    #[serde(default)]
    pub sort_order: i32,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertSnippetInput {
    pub id: Option<String>,
    pub label: String,
    pub command: String,
    #[serde(default)]
    pub description: Option<String>,
    pub scope_type: Option<String>,
    pub scope_id: Option<String>,
    pub category: Option<String>,
    pub exec_mode: Option<String>,
    pub cwd: Option<String>,
    pub skip_device_init: Option<bool>,
    pub confirm_before_run: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRule {
    pub id: String,
    pub keyword: String,
    /// 'err' | 'warn' | 'amber' | 'ok' | 'teal' | 'cyan' | 'info' | 'indigo' | 'purple' | 'pink'
    pub tone: String,
    pub enabled: bool,
    pub is_regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppPreferences {
    pub ui_theme: String,
    pub term_theme: String,
    pub font_size: u16,
    pub default_wrap: bool,
    pub group_by_day: bool,
    pub show_snippets: bool,
    pub term_default_dock: String,
    pub max_log_lines: usize,
    pub auto_reconnect: bool,
    pub safe_ip_edit: bool,
    /// Max background devices kept in WarmIdle (multiplexed SSH without active log polling)
    pub max_warm_devices: usize,
    /// Seconds before an unleased WarmIdle device transitions to Cool and frees its SSH socket
    pub warm_idle_timeout_secs: u64,
    /// Seconds before a WarmIdle device holding an open terminal cools down (`0` = never auto-sleep)
    pub terminal_idle_timeout_secs: u64,
    /// SSH keepalive interval in seconds for rapid disconnect detection
    pub keepalive_interval_secs: u64,
    /// Update source strategy: "auto" (Gitee -> GitHub) | "gitee" | "github" | "custom"
    pub update_source: String,
    /// Optional custom LAN/mirror `latest.json` endpoint URL when `update_source == "custom"`
    pub update_custom_url: String,
    /// Silently check for updates once on startup (shows subtle badge only, never modal popup)
    pub update_auto_check: bool,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            ui_theme: "warm-light".into(),
            term_theme: "follow".into(),
            font_size: 12,
            default_wrap: false,
            group_by_day: true,
            show_snippets: true,
            term_default_dock: "bottom".into(),
            max_log_lines: 10_000,
            auto_reconnect: true,
            safe_ip_edit: true,
            max_warm_devices: 3,
            warm_idle_timeout_secs: 300,
            terminal_idle_timeout_secs: 3600,
            keepalive_interval_secs: 5,
            update_source: "auto".into(),
            update_custom_url: String::new(),
            update_auto_check: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebShortcutRecord {
    pub id: String,
    pub device_id: Option<String>,
    pub label: String,
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub path: String,
    pub sort_order: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertWebShortcutInput {
    pub id: Option<String>,
    pub device_id: Option<String>,
    pub label: String,
    pub scheme: Option<String>,
    pub host: Option<String>,
    pub port: u16,
    pub path: Option<String>,
    pub sort_order: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoardPresetRecord {
    pub id: String,
    pub role: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub password: String,
    #[serde(default)]
    pub log_root: String,
    #[serde(default)]
    pub default_dir: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

impl std::fmt::Debug for BoardPresetRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BoardPresetRecord")
            .field("id", &self.id)
            .field("role", &self.role)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &if self.password.is_empty() { "" } else { "***" })
            .field("log_root", &self.log_root)
            .field("default_dir", &self.default_dir)
            .field("note", &self.note)
            .field("sort_order", &self.sort_order)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertBoardPresetInput {
    pub id: Option<String>,
    pub role: String,
    pub host: String,
    pub port: Option<u16>,
    pub username: String,
    pub password: Option<String>,
    pub log_root: Option<String>,
    pub default_dir: Option<String>,
    pub note: Option<String>,
    pub sort_order: Option<i64>,
}

impl std::fmt::Debug for UpsertBoardPresetInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let masked_pwd = self
            .password
            .as_deref()
            .map(|p| if p.is_empty() { "" } else { "***" });
        f.debug_struct("UpsertBoardPresetInput")
            .field("id", &self.id)
            .field("role", &self.role)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &masked_pwd)
            .field("log_root", &self.log_root)
            .field("default_dir", &self.default_dir)
            .field("note", &self.note)
            .field("sort_order", &self.sort_order)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleSections {
    #[serde(default = "default_true")]
    pub devices: bool,
    #[serde(default = "default_true")]
    pub bookmarks: bool,
    #[serde(default = "default_true")]
    pub snippets: bool,
    #[serde(default = "default_true")]
    pub highlight_rules: bool,
    #[serde(default = "default_true")]
    pub mqtt: bool,
    #[serde(default = "default_true")]
    pub web_shortcuts: bool,
    #[serde(default = "default_true")]
    pub board_presets: bool,
}

fn default_true() -> bool {
    true
}

impl Default for BundleSections {
    fn default() -> Self {
        Self {
            devices: true,
            bookmarks: true,
            snippets: true,
            highlight_rules: true,
            mqtt: true,
            web_shortcuts: true,
            board_presets: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BundleImportMode {
    #[default]
    Merge,
    Overwrite,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundleSecretCounts {
    #[serde(default)]
    pub devices: usize,
    #[serde(default)]
    pub routes: usize,
    #[serde(default)]
    pub mqtt_brokers: usize,
    #[serde(default)]
    pub board_presets: usize,
}

impl BundleSecretCounts {
    pub fn total(&self) -> usize {
        self.devices + self.routes + self.mqtt_brokers + self.board_presets
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedSecretsEnvelope {
    pub version: u32,
    pub kdf: String,
    pub iterations: u32,
    pub salt: String,
    pub cipher: String,
    pub ciphertext: String,
    #[serde(default)]
    pub counts: BundleSecretCounts,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportOptions {
    #[serde(default)]
    pub sections: BundleSections,
    #[serde(default)]
    pub mode: BundleImportMode,
    /// Optional passphrase to decrypt `bundle.encrypted_secrets` when present.
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportReport {
    pub devices_added: usize,
    pub devices_updated: usize,
    pub bookmarks_imported: usize,
    pub snippets_imported: usize,
    pub highlight_rules_imported: usize,
    pub mqtt_brokers_imported: usize,
    pub mqtt_subscriptions_imported: usize,
    #[serde(default)]
    pub web_shortcuts_imported: usize,
    #[serde(default)]
    pub board_presets_imported: usize,
    #[serde(default)]
    pub secrets_imported: usize,
    #[serde(default)]
    pub secrets_skipped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamInventoryBundle {
    pub version: u32,
    pub exported_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub included_sections: Option<Vec<String>>,
    #[serde(default)]
    pub groups: Vec<DeviceGroup>,
    #[serde(default)]
    pub devices: Vec<DeviceRecord>,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub snippets: Vec<TerminalSnippet>,
    #[serde(default)]
    pub highlight_rules: Vec<HighlightRule>,
    #[serde(default)]
    pub mqtt_brokers: Vec<MqttBrokerRecord>,
    #[serde(default)]
    pub mqtt_subscriptions: Vec<MqttSubscriptionRecord>,
    #[serde(default)]
    pub web_shortcuts: Vec<WebShortcutRecord>,
    #[serde(default)]
    pub board_presets: Vec<BoardPresetRecord>,
    /// Optional passphrase-encrypted credential envelope (never plaintext).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_secrets: Option<EncryptedSecretsEnvelope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyImportReport {
    pub imported_devices: usize,
    pub imported_routes: usize,
    pub imported_secrets: usize,
    pub imported_bookmarks: usize,
    pub skipped: bool,
    pub message: String,
}

fn default_mqtt_protocol() -> String {
    "3.1.1".to_string()
}

fn default_mqtt_transport() -> String {
    "tcp".to_string()
}

fn default_mqtt_ws_path() -> String {
    "/mqtt".to_string()
}

pub fn normalize_mqtt_protocol(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some("5") | Some("5.0") | Some("v5") => "5.0".to_string(),
        _ => "3.1.1".to_string(),
    }
}

pub fn normalize_mqtt_transport(raw: Option<&str>, fallback_use_tls: bool) -> String {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("tls") | Some("mqtts") | Some("ssl") => "tls".to_string(),
        Some("ws") => "ws".to_string(),
        Some("wss") => "wss".to_string(),
        Some("tcp") | Some("mqtt") => "tcp".to_string(),
        _ => {
            if fallback_use_tls {
                "tls".to_string()
            } else {
                "tcp".to_string()
            }
        }
    }
}

pub fn normalize_mqtt_ws_path(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("/mqtt").trim();
    if trimmed.is_empty() {
        "/mqtt".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MqttBrokerRecord {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub client_id: String,
    #[serde(default = "default_mqtt_protocol")]
    pub protocol_version: String,
    #[serde(default = "default_mqtt_transport")]
    pub transport: String,
    #[serde(default = "default_mqtt_ws_path")]
    pub ws_path: String,
    pub username: String,
    pub has_password: bool,
    pub use_tls: bool,
    #[serde(default)]
    pub tls_insecure: bool,
    #[serde(default)]
    pub ca_cert_path: String,
    #[serde(default)]
    pub client_cert_path: String,
    #[serde(default)]
    pub client_key_path: String,
    pub via_device_ssh: bool,
    pub keep_alive_secs: u16,
    pub clean_session: bool,
    #[serde(default)]
    pub is_default: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertMqttBrokerInput {
    pub id: Option<String>,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub client_id: Option<String>,
    pub protocol_version: Option<String>,
    pub transport: Option<String>,
    pub ws_path: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub clear_password: Option<bool>,
    pub use_tls: Option<bool>,
    pub tls_insecure: Option<bool>,
    pub ca_cert_path: Option<String>,
    pub client_cert_path: Option<String>,
    pub client_key_path: Option<String>,
    pub via_device_ssh: Option<bool>,
    pub keep_alive_secs: Option<u16>,
    pub clean_session: Option<bool>,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceMqttProfile {
    pub device_id: String,
    pub broker_id: Option<String>,
    pub client_id: String,
    pub updated_at: String,
}

fn default_mqtt_direction() -> String {
    "up".to_string()
}

pub fn normalize_mqtt_direction(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some(v) if v.eq_ignore_ascii_case("down") => "down".to_string(),
        _ => "up".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MqttSubscriptionRecord {
    pub id: String,
    pub device_id: String,
    pub alias: String,
    pub topic_filter: String,
    #[serde(default = "default_mqtt_direction")]
    pub direction: String,
    pub qos: u8,
    pub color: String,
    pub enabled: bool,
    pub sort_order: i32,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertMqttSubscriptionInput {
    pub id: Option<String>,
    pub device_id: String,
    pub alias: Option<String>,
    pub topic_filter: String,
    pub direction: Option<String>,
    pub qos: Option<u8>,
    pub color: Option<String>,
    pub enabled: Option<bool>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

pub fn derive_short_code(name: &str, host: &str) -> String {
    // Prefer last numeric token in name (e.g. "robot-b2-181" -> "181", "rk3588-09" -> "09")
    let digits: String = name
        .rsplit(|c: char| !c.is_ascii_alphanumeric())
        .find(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or("")
        .chars()
        .rev()
        .take(3)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if !digits.is_empty() {
        return digits;
    }

    // Fallback: last octet of IPv4 host
    if let Some(last_octet) = host.rsplit('.').next() {
        if !last_octet.is_empty() && last_octet.len() <= 3 && last_octet.chars().all(|c| c.is_ascii_digit()) {
            return last_octet.to_string();
        }
    }

    // Fallback: first 2 uppercase ASCII chars or first 2 Unicode chars
    let trimmed = name.trim();
    let code: String = trimmed.chars().take(2).collect();
    if code.is_ascii() {
        code.to_uppercase()
    } else {
        code
    }
}
