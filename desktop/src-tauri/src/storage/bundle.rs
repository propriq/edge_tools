use crate::error::AppResult;
use crate::storage::db::Storage;
use crate::storage::models::{
    BundleImportMode, BundleImportOptions, BundleImportReport, BundleSections, TeamInventoryBundle,
};
use rusqlite::params;
use std::collections::{HashMap, HashSet};

impl Storage {
    // ------------------------------------------------------------------
    // Team Inventory Export / Import (never exports passwords or secrets!)
    // ------------------------------------------------------------------

    pub fn export_team_bundle(&self) -> AppResult<TeamInventoryBundle> {
        self.export_team_bundle_filtered(BundleSections::default())
    }

    pub fn export_team_bundle_filtered(
        &self,
        sections: BundleSections,
    ) -> AppResult<TeamInventoryBundle> {
        let mut included = Vec::new();
        if sections.devices {
            included.push("devices".to_string());
        }
        if sections.bookmarks {
            included.push("bookmarks".to_string());
        }
        if sections.snippets {
            included.push("snippets".to_string());
        }
        if sections.highlight_rules {
            included.push("highlightRules".to_string());
        }
        if sections.mqtt {
            included.push("mqtt".to_string());
        }
        if sections.web_shortcuts {
            included.push("webShortcuts".to_string());
        }
        Ok(TeamInventoryBundle {
            version: 2,
            exported_at: chrono::Utc::now().to_rfc3339(),
            included_sections: Some(included),
            groups: if sections.devices {
                self.list_groups()?
            } else {
                Vec::new()
            },
            devices: if sections.devices {
                self.list_devices()?
            } else {
                Vec::new()
            },
            bookmarks: if sections.bookmarks {
                self.list_bookmarks()?
            } else {
                Vec::new()
            },
            snippets: if sections.snippets {
                self.list_snippets()?
            } else {
                Vec::new()
            },
            highlight_rules: if sections.highlight_rules {
                self.list_highlight_rules()?
            } else {
                Vec::new()
            },
            mqtt_brokers: if sections.mqtt {
                self.list_mqtt_brokers()?
            } else {
                Vec::new()
            },
            mqtt_subscriptions: if sections.mqtt {
                self.list_all_mqtt_subscriptions()?
            } else {
                Vec::new()
            },
            web_shortcuts: if sections.web_shortcuts {
                self.list_web_shortcuts()?
            } else {
                Vec::new()
            },
        })
    }

    pub fn import_team_bundle(&self, bundle: TeamInventoryBundle) -> AppResult<usize> {
        let report = self.import_team_bundle_with_options(bundle, BundleImportOptions::default())?;
        Ok(report.devices_added)
    }

    pub fn import_team_bundle_with_options(
        &self,
        bundle: TeamInventoryBundle,
        options: BundleImportOptions,
    ) -> AppResult<BundleImportReport> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().to_rfc3339();
        let overwrite = options.mode == BundleImportMode::Overwrite;
        let sections = options.sections;
        let mut report = BundleImportReport::default();

        // Always load existing device IDs/names so MQTT subscriptions can remap cleanly
        // even when importing MQTT without importing devices.
        let mut existing_devices_by_name: HashMap<String, String> = HashMap::new();
        let mut valid_device_ids: HashSet<String> = HashSet::new();
        {
            let mut stmt = tx.prepare("SELECT id, name FROM devices")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows.flatten() {
                valid_device_ids.insert(row.0.clone());
                existing_devices_by_name.insert(row.1, row.0);
            }
        }
        let mut device_id_remap: HashMap<String, String> = HashMap::new();

        if sections.devices {
            // Build group ID remapping so name collisions reuse existing group IDs
            // instead of leaving imported devices orphaned in a missing group_id.
            let mut existing_groups_by_name: HashMap<String, String> = HashMap::new();
            let mut valid_group_ids: HashSet<String> = HashSet::new();
            {
                let mut stmt = tx.prepare("SELECT id, name FROM device_groups")?;
                let rows =
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                for row in rows.flatten() {
                    valid_group_ids.insert(row.0.clone());
                    existing_groups_by_name.insert(row.1, row.0);
                }
            }

            let mut group_id_remap: HashMap<String, String> = HashMap::new();
            for g in &bundle.groups {
                if let Some(existing_id) = existing_groups_by_name.get(&g.name) {
                    if overwrite {
                        let _ = tx.execute(
                            "UPDATE device_groups SET sort_order = ?1 WHERE id = ?2",
                            params![g.sort_order, existing_id],
                        );
                    }
                    group_id_remap.insert(g.id.clone(), existing_id.clone());
                    continue;
                }
                tx.execute(
                    "INSERT OR IGNORE INTO device_groups (id, name, sort_order, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![g.id, g.name, g.sort_order, now],
                )?;
                valid_group_ids.insert(g.id.clone());
                existing_groups_by_name.insert(g.name.clone(), g.id.clone());
                group_id_remap.insert(g.id.clone(), g.id.clone());
            }

            // Pass 1: insert (or update in overwrite mode) devices without jump/host FK so ordering never fails
            for d in &bundle.devices {
                let resolved_group_id = group_id_remap
                    .get(&d.group_id)
                    .cloned()
                    .filter(|id| valid_group_ids.contains(id))
                    .unwrap_or_else(|| "ungrouped".to_string());

                let existing_target_id = if valid_device_ids.contains(&d.id) {
                    Some(d.id.clone())
                } else {
                    existing_devices_by_name.get(&d.name).cloned()
                };

                if let Some(target_id) = existing_target_id {
                    device_id_remap.insert(d.id.clone(), target_id.clone());
                    if overwrite {
                        let updated = tx.execute(
                            "UPDATE devices SET
                                name = ?1, short_code = ?2, kind = ?3, group_id = ?4, favorite = ?5,
                                host = ?6, port = ?7, username = ?8, auth_type = ?9, key_path = ?10,
                                is_jump_host = ?11, board_role = ?12, log_root = ?13, default_dir = ?14,
                                web_port = ?15, notes = ?16, sort_order = ?17, updated_at = ?18
                             WHERE id = ?19",
                            params![
                                d.name,
                                d.short_code,
                                d.kind,
                                resolved_group_id,
                                i64::from(d.favorite),
                                d.host,
                                i64::from(d.port),
                                d.username,
                                d.auth_type,
                                d.key_path,
                                i64::from(d.is_jump_host),
                                d.board_role,
                                d.log_root,
                                d.default_dir,
                                d.web_port.map(i64::from),
                                d.notes,
                                d.sort_order,
                                now,
                                target_id,
                            ],
                        )?;
                        report.devices_updated += updated;
                    }
                    continue;
                }

                let changed = tx.execute(
                    "INSERT OR IGNORE INTO devices (
                        id, name, short_code, kind, group_id, favorite, host, port, username,
                        auth_type, key_path, jump_device_id, is_jump_host, host_device_id, board_role,
                        log_root, default_dir, web_port, notes, sort_order, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, NULL, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
                    params![
                        d.id,
                        d.name,
                        d.short_code,
                        d.kind,
                        resolved_group_id,
                        i64::from(d.favorite),
                        d.host,
                        i64::from(d.port),
                        d.username,
                        d.auth_type,
                        d.key_path,
                        i64::from(d.is_jump_host),
                        d.board_role,
                        d.log_root,
                        d.default_dir,
                        d.web_port.map(i64::from),
                        d.notes,
                        d.sort_order,
                        now,
                        now,
                    ],
                )?;
                if changed > 0 {
                    valid_device_ids.insert(d.id.clone());
                    existing_devices_by_name.insert(d.name.clone(), d.id.clone());
                    device_id_remap.insert(d.id.clone(), d.id.clone());
                    report.devices_added += changed;
                }
            }

            // Pass 2: link physical companion hosts, jump hosts & routes
            for d in &bundle.devices {
                let resolved_self = device_id_remap
                    .get(&d.id)
                    .map(String::as_str)
                    .unwrap_or(d.id.as_str());
                if !valid_device_ids.contains(resolved_self) {
                    continue;
                }
                if let Some(ref host_id) = d.host_device_id {
                    let resolved_host = device_id_remap
                        .get(host_id)
                        .map(String::as_str)
                        .unwrap_or(host_id.as_str());
                    if resolved_host != resolved_self && valid_device_ids.contains(resolved_host) {
                        let _ = tx.execute(
                            "UPDATE devices SET host_device_id = ?1, jump_device_id = ?1, is_jump_host = 0 WHERE id = ?2",
                            params![resolved_host, resolved_self],
                        );
                    }
                } else if let Some(ref jump_id) = d.jump_device_id {
                    let resolved_jump = device_id_remap
                        .get(jump_id)
                        .map(String::as_str)
                        .unwrap_or(jump_id.as_str());
                    if resolved_jump != resolved_self && valid_device_ids.contains(resolved_jump) {
                        let _ = tx.execute(
                            "UPDATE devices SET host_device_id = NULL, jump_device_id = ?1 WHERE id = ?2",
                            params![resolved_jump, resolved_self],
                        );
                    }
                } else if overwrite {
                    let _ = tx.execute(
                        "UPDATE devices SET host_device_id = NULL, jump_device_id = NULL WHERE id = ?1",
                        params![resolved_self],
                    );
                }

                if overwrite && !d.routes.is_empty() {
                    let _ = tx.execute(
                        "DELETE FROM device_routes WHERE device_id = ?1",
                        params![resolved_self],
                    );
                }
                for r in &d.routes {
                    let resolved_rt_jump = r.jump_device_id.as_deref().and_then(|jid| {
                        let mapped = device_id_remap.get(jid).map(String::as_str).unwrap_or(jid);
                        if mapped != resolved_self && valid_device_ids.contains(mapped) {
                            Some(mapped)
                        } else {
                            None
                        }
                    });
                    let _ = tx.execute(
                        "INSERT OR IGNORE INTO device_routes (
                            id, device_id, name, host, port, username, auth_type, key_path, jump_device_id, is_active, sort_order
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                        params![
                            r.id,
                            resolved_self,
                            r.name,
                            r.host,
                            i64::from(r.port),
                            r.username,
                            r.auth_type,
                            r.key_path,
                            resolved_rt_jump,
                            i64::from(r.is_active),
                            r.sort_order,
                        ],
                    );
                }
            }
        } else {
            // Even when skipping devices import, remap bundle device IDs by name so MQTT subscriptions match local devices
            for d in &bundle.devices {
                if valid_device_ids.contains(&d.id) {
                    device_id_remap.insert(d.id.clone(), d.id.clone());
                } else if let Some(existing_id) = existing_devices_by_name.get(&d.name) {
                    device_id_remap.insert(d.id.clone(), existing_id.clone());
                }
            }
        }

        if sections.bookmarks {
            if overwrite {
                tx.execute("DELETE FROM bookmarks", [])?;
            }
            for bm in &bundle.bookmarks {
                let changed = tx.execute(
                    "INSERT OR IGNORE INTO bookmarks (id, scope, label, path, is_logs, sort_order) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![bm.id, bm.scope, bm.label, bm.path, i64::from(bm.is_logs), bm.sort_order],
                )?;
                report.bookmarks_imported += changed;
            }
        }

        if sections.snippets {
            if overwrite {
                tx.execute("DELETE FROM terminal_snippets", [])?;
            }
            for sn in &bundle.snippets {
                let changed = tx.execute(
                    "INSERT OR IGNORE INTO terminal_snippets (id, label, command, description, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![sn.id, sn.label, sn.command, sn.description, sn.sort_order],
                )?;
                report.snippets_imported += changed;
            }
        }

        if sections.highlight_rules {
            if overwrite {
                tx.execute("DELETE FROM highlight_rules", [])?;
            }
            for rule in &bundle.highlight_rules {
                let changed = tx.execute(
                    "INSERT OR IGNORE INTO highlight_rules
                        (id, keyword, tone, enabled, is_regex, case_sensitive, whole_word, sort_order)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        rule.id,
                        rule.keyword,
                        rule.tone,
                        i64::from(rule.enabled),
                        i64::from(rule.is_regex),
                        i64::from(rule.case_sensitive),
                        i64::from(rule.whole_word),
                        rule.sort_order
                    ],
                )?;
                report.highlight_rules_imported += changed;
            }
        }

        if sections.mqtt {
            // MQTT Brokers (credentials are intentionally excluded from bundles; overwrite preserves local passwords)
            let mut has_local_default: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE is_default != 0)",
                [],
                |row| row.get(0),
            )?;
            for broker in &bundle.mqtt_brokers {
                let id = broker.id.trim();
                let name = broker.name.trim();
                let host = broker.host.trim();
                if id.is_empty() || name.is_empty() || host.is_empty() {
                    continue;
                }
                let port = if broker.port == 0 { 1883 } else { broker.port };
                let keep_alive_secs = broker.keep_alive_secs.clamp(5, 3600);
                let protocol_version =
                    crate::storage::models::normalize_mqtt_protocol(Some(&broker.protocol_version));
                let transport = crate::storage::models::normalize_mqtt_transport(
                    Some(&broker.transport),
                    broker.use_tls,
                );
                let use_tls = transport == "tls" || transport == "wss";
                let ws_path =
                    crate::storage::models::normalize_mqtt_ws_path(Some(&broker.ws_path));
                let created_at = if broker.created_at.trim().is_empty() {
                    now.as_str()
                } else {
                    broker.created_at.as_str()
                };
                let updated_at = if broker.updated_at.trim().is_empty() {
                    now.as_str()
                } else {
                    broker.updated_at.as_str()
                };
                let apply_default = broker.is_default && (overwrite || !has_local_default);
                if apply_default {
                    tx.execute(
                        "UPDATE mqtt_brokers SET is_default = 0 WHERE id != ?1",
                        [id],
                    )?;
                }
                let sql = if overwrite {
                    "INSERT INTO mqtt_brokers (
                        id, name, host, port, client_id, protocol_version, transport, ws_path,
                        username, use_tls, tls_insecure, ca_cert_path, client_cert_path, client_key_path,
                        via_device_ssh, keep_alive_secs, clean_session, is_default, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
                     ON CONFLICT(id) DO UPDATE SET
                        name = excluded.name,
                        host = excluded.host,
                        port = excluded.port,
                        client_id = excluded.client_id,
                        protocol_version = excluded.protocol_version,
                        transport = excluded.transport,
                        ws_path = excluded.ws_path,
                        username = excluded.username,
                        use_tls = excluded.use_tls,
                        tls_insecure = excluded.tls_insecure,
                        ca_cert_path = excluded.ca_cert_path,
                        client_cert_path = excluded.client_cert_path,
                        client_key_path = excluded.client_key_path,
                        via_device_ssh = excluded.via_device_ssh,
                        keep_alive_secs = excluded.keep_alive_secs,
                        clean_session = excluded.clean_session,
                        is_default = excluded.is_default,
                        updated_at = excluded.updated_at"
                } else {
                    "INSERT OR IGNORE INTO mqtt_brokers (
                        id, name, host, port, client_id, protocol_version, transport, ws_path,
                        username, use_tls, tls_insecure, ca_cert_path, client_cert_path, client_key_path,
                        via_device_ssh, keep_alive_secs, clean_session, is_default, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)"
                };
                let changed = tx.execute(
                    sql,
                    params![
                        id,
                        name,
                        host,
                        i64::from(port),
                        broker.client_id.trim(),
                        protocol_version,
                        transport,
                        ws_path,
                        broker.username.trim(),
                        i64::from(use_tls),
                        i64::from(broker.tls_insecure),
                        broker.ca_cert_path.trim(),
                        broker.client_cert_path.trim(),
                        broker.client_key_path.trim(),
                        i64::from(broker.via_device_ssh),
                        i64::from(keep_alive_secs),
                        i64::from(broker.clean_session),
                        i64::from(apply_default),
                        created_at,
                        updated_at,
                    ],
                )?;
                if apply_default && changed > 0 {
                    has_local_default = true;
                }
                report.mqtt_brokers_imported += changed;
            }
            let has_any_default: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE is_default != 0)",
                [],
                |row| row.get(0),
            )?;
            if !has_any_default {
                tx.execute(
                    "UPDATE mqtt_brokers
                        SET is_default = 1
                      WHERE id = (SELECT id FROM mqtt_brokers ORDER BY created_at ASC, name ASC LIMIT 1)",
                    [],
                )?;
            }

            // Per-device MQTT subscription groups (skip any orphaned device_id safely)
            for sub in &bundle.mqtt_subscriptions {
                let id = sub.id.trim();
                let topic_filter = sub.topic_filter.trim();
                if id.is_empty() || topic_filter.is_empty() {
                    continue;
                }
                let resolved_device_id = device_id_remap
                    .get(&sub.device_id)
                    .map(String::as_str)
                    .unwrap_or(sub.device_id.as_str());
                if !valid_device_ids.contains(resolved_device_id) {
                    continue;
                }
                let direction =
                    crate::storage::models::normalize_mqtt_direction(Some(&sub.direction));
                let color = if sub.color.trim().is_empty() {
                    "#3b6ff0"
                } else {
                    sub.color.trim()
                };
                let created_at = if sub.created_at.trim().is_empty() {
                    now.as_str()
                } else {
                    sub.created_at.as_str()
                };
                let sql = if overwrite {
                    "INSERT INTO device_mqtt_subscriptions (
                        id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        device_id = excluded.device_id,
                        alias = excluded.alias,
                        topic_filter = excluded.topic_filter,
                        direction = excluded.direction,
                        qos = excluded.qos,
                        color = excluded.color,
                        enabled = excluded.enabled,
                        sort_order = excluded.sort_order"
                } else {
                    "INSERT OR IGNORE INTO device_mqtt_subscriptions (
                        id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
                };
                let changed = tx.execute(
                    sql,
                    params![
                        id,
                        resolved_device_id,
                        sub.alias.trim(),
                        topic_filter,
                        direction,
                        i64::from(sub.qos.min(2)),
                        color,
                        i64::from(sub.enabled),
                        sub.sort_order,
                        created_at,
                    ],
                )?;
                report.mqtt_subscriptions_imported += changed;
            }
        }

        if sections.web_shortcuts {
            for sc in &bundle.web_shortcuts {
                let id = sc.id.trim();
                let label = sc.label.trim();
                if id.is_empty() || label.is_empty() || sc.port == 0 {
                    continue;
                }
                let resolved_device_id: Option<String> = match sc.device_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(raw_did) => {
                        let mapped = device_id_remap
                            .get(raw_did)
                            .map(String::as_str)
                            .unwrap_or(raw_did);
                        if !valid_device_ids.contains(mapped) {
                            continue;
                        }
                        Some(mapped.to_string())
                    }
                    None => None,
                };
                let scheme = crate::tunnel::normalize_web_scheme(Some(&sc.scheme));
                let host = if sc.host.trim().is_empty() {
                    "127.0.0.1"
                } else {
                    sc.host.trim()
                };
                let path = crate::tunnel::normalize_web_path(Some(&sc.path));
                let created_at = if sc.created_at.trim().is_empty() {
                    now.as_str()
                } else {
                    sc.created_at.as_str()
                };
                let sql = if overwrite {
                    "INSERT INTO web_shortcuts (
                        id, device_id, label, scheme, host, port, path, sort_order, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(id) DO UPDATE SET
                        device_id = excluded.device_id,
                        label = excluded.label,
                        scheme = excluded.scheme,
                        host = excluded.host,
                        port = excluded.port,
                        path = excluded.path,
                        sort_order = excluded.sort_order"
                } else {
                    "INSERT OR IGNORE INTO web_shortcuts (
                        id, device_id, label, scheme, host, port, path, sort_order, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
                };
                let changed = tx.execute(
                    sql,
                    params![
                        id,
                        &resolved_device_id,
                        label,
                        &scheme,
                        host,
                        i64::from(sc.port),
                        &path,
                        sc.sort_order,
                        created_at,
                    ],
                )?;
                report.web_shortcuts_imported += changed;
            }
        }

        tx.commit()?;
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::{
        CreateDeviceInput, MqttSubscriptionRecord, UpsertMqttBrokerInput,
        UpsertMqttSubscriptionInput,
    };
    use tempfile::tempdir;

    #[test]
    fn team_bundle_export_import_includes_mqtt_without_secrets_and_is_idempotent() {
        let src_dir = tempdir().unwrap();
        let src = Storage::open(src_dir.path()).unwrap();

        let grp = src.create_group("巡检车队").unwrap();
        let dev = src
            .create_device(CreateDeviceInput {
                name: "robot-mqtt-01".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some(grp.id.clone()),
                favorite: Some(true),
                host: "10.0.2.10".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("super-secret-ssh-pw".into()),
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
            })
            .unwrap();

        let broker = src
            .upsert_mqtt_broker(UpsertMqttBrokerInput {
                id: None,
                name: "现场主 Broker".into(),
                host: "10.0.2.100".into(),
                port: Some(8883),
                client_id: Some("ops-console".into()),
                protocol_version: Some("5.0".into()),
                transport: Some("tls".into()),
                ws_path: None,
                username: Some("mqtt_ops".into()),
                password: Some("super-secret-mqtt-pw".into()),
                clear_password: None,
                use_tls: Some(true),
                tls_insecure: Some(true),
                ca_cert_path: None,
                client_cert_path: None,
                client_key_path: None,
                via_device_ssh: Some(true),
                keep_alive_secs: Some(45),
                clean_session: Some(false),
                is_default: None,
            })
            .unwrap();

        let sub1 = src
            .upsert_mqtt_subscription(UpsertMqttSubscriptionInput {
                id: None,
                device_id: dev.id.clone(),
                alias: Some("心跳与状态".into()),
                topic_filter: "/robot/01/status/#".into(),
                direction: Some("up".into()),
                qos: Some(1),
                color: Some("#11847b".into()),
                enabled: Some(true),
            })
            .unwrap();
        let sub2 = src
            .upsert_mqtt_subscription(UpsertMqttSubscriptionInput {
                id: None,
                device_id: dev.id.clone(),
                alias: Some("感知调试".into()),
                topic_filter: "/robot/01/perception/+".into(),
                direction: Some("down".into()),
                qos: Some(2),
                color: Some("#3b6ff0".into()),
                enabled: Some(false),
            })
            .unwrap();

        let exported = src.export_team_bundle().unwrap();
        assert_eq!(exported.mqtt_brokers.len(), 1);
        assert_eq!(exported.mqtt_subscriptions.len(), 2);

        // Security invariant: exported JSON must never contain plaintext OR encrypted secrets.
        let json = serde_json::to_string(&exported).unwrap();
        assert!(!json.contains("super-secret-ssh-pw"));
        assert!(!json.contains("super-secret-mqtt-pw"));
        assert!(!json.contains("gAAAAA"));

        // Import into a brand-new database
        let dst_dir = tempdir().unwrap();
        let dst = Storage::open(dst_dir.path()).unwrap();
        let parsed: TeamInventoryBundle = serde_json::from_str(&json).unwrap();
        let imported_count = dst.import_team_bundle(parsed.clone()).unwrap();
        assert_eq!(imported_count, 1);

        let dst_brokers = dst.list_mqtt_brokers().unwrap();
        assert_eq!(dst_brokers.len(), 1);
        assert_eq!(dst_brokers[0].id, broker.id);
        assert_eq!(dst_brokers[0].name, "现场主 Broker");
        assert_eq!(dst_brokers[0].host, "10.0.2.100");
        assert_eq!(dst_brokers[0].port, 8883);
        assert_eq!(dst_brokers[0].username, "mqtt_ops");
        assert!(dst_brokers[0].use_tls);
        assert!(dst_brokers[0].via_device_ssh);
        assert_eq!(dst_brokers[0].keep_alive_secs, 45);
        assert!(!dst_brokers[0].clean_session);
        // Secrets were never imported into the destination vault
        assert!(!dst_brokers[0].has_password);
        assert!(dst.get_mqtt_broker_password(&broker.id).unwrap().is_none());
        assert!(dst.get_device_secret(&dev.id, "password").unwrap().is_none());

        let dst_subs = dst.list_device_mqtt_subscriptions(&dev.id).unwrap();
        assert_eq!(dst_subs.len(), 2);
        assert_eq!(dst_subs[0].id, sub1.id);
        assert_eq!(dst_subs[0].topic_filter, "/robot/01/status/#");
        assert_eq!(dst_subs[0].qos, 1);
        assert!(dst_subs[0].enabled);
        assert_eq!(dst_subs[1].id, sub2.id);
        assert_eq!(dst_subs[1].topic_filter, "/robot/01/perception/+");
        assert_eq!(dst_subs[1].qos, 2);
        assert!(!dst_subs[1].enabled);

        // Idempotency: importing the same bundle again creates zero duplicates
        let second_count = dst.import_team_bundle(parsed).unwrap();
        assert_eq!(second_count, 0);
        assert_eq!(dst.list_mqtt_brokers().unwrap().len(), 1);
        assert_eq!(dst.list_all_mqtt_subscriptions().unwrap().len(), 2);
    }

    #[test]
    fn team_bundle_import_accepts_legacy_json_without_mqtt_fields() {
        let legacy_json = r#"{
            "version": 2,
            "exportedAt": "2026-01-01T00:00:00Z",
            "groups": [
                { "id": "grp-legacy", "name": "旧分组", "sortOrder": 0, "createdAt": "2026-01-01T00:00:00Z" }
            ],
            "devices": [
                {
                    "id": "dev-legacy-1",
                    "name": "legacy-edge-01",
                    "shortCode": "01",
                    "kind": "edge",
                    "groupId": "grp-legacy",
                    "favorite": false,
                    "host": "10.0.9.1",
                    "port": 22,
                    "username": "root",
                    "authType": "password",
                    "keyPath": "",
                    "jumpDeviceId": null,
                    "isJumpHost": false,
                    "logRoot": "~/workspace/logs",
                    "defaultDir": "~/workspace",
                    "webPort": null,
                    "notes": "",
                    "sortOrder": 0,
                    "hasSecret": false,
                    "routes": [],
                    "createdAt": "2026-01-01T00:00:00Z",
                    "updatedAt": "2026-01-01T00:00:00Z"
                }
            ],
            "bookmarks": [],
            "snippets": [],
            "highlightRules": []
        }"#;

        let bundle: TeamInventoryBundle = serde_json::from_str(legacy_json).unwrap();
        assert!(bundle.mqtt_brokers.is_empty());
        assert!(bundle.mqtt_subscriptions.is_empty());

        let dst_dir = tempdir().unwrap();
        let dst = Storage::open(dst_dir.path()).unwrap();
        let imported = dst.import_team_bundle(bundle).unwrap();
        assert_eq!(imported, 1);
        assert_eq!(dst.get_device("dev-legacy-1").unwrap().name, "legacy-edge-01");
        assert!(dst.list_mqtt_brokers().unwrap().is_empty());
        assert!(dst.list_all_mqtt_subscriptions().unwrap().is_empty());
    }

    #[test]
    fn team_bundle_import_skips_orphan_mqtt_subscriptions_without_failing() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let mut bundle = store.export_team_bundle().unwrap();
        bundle.mqtt_subscriptions.push(MqttSubscriptionRecord {
            id: "mqs-orphan".into(),
            device_id: "dev-does-not-exist".into(),
            alias: "孤儿订阅".into(),
            topic_filter: "/orphan/#".into(),
            direction: "up".into(),
            qos: 0,
            color: "#3b6ff0".into(),
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        });

        let imported = store.import_team_bundle(bundle).unwrap();
        assert_eq!(imported, 0);
        assert!(store.list_all_mqtt_subscriptions().unwrap().is_empty());
    }

    #[test]
    fn selective_export_and_overwrite_preserves_unchecked_sections_and_local_passwords() {
        let src_dir = tempdir().unwrap();
        let src = Storage::open(src_dir.path()).unwrap();
        let src_dev = src
            .create_device(CreateDeviceInput {
                name: "robot-alpha".into(),
                short_code: Some("RA".into()),
                kind: Some("edge".into()),
                group_id: None,
                favorite: Some(true),
                host: "192.168.10.200".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("src-secret".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: Some("~/new_logs".into()),
                default_dir: Some("~/new_ws".into()),
                web_port: Some(8080),
                notes: Some("updated from bundle".into()),
            })
            .unwrap();
        src.upsert_snippet(Some("sn-bundle".into()), "远端命令", "echo from-bundle", "")
            .unwrap();

        // Selective export: devices ONLY (snippets unchecked -> empty in JSON)
        let partial = src
            .export_team_bundle_filtered(BundleSections {
                devices: true,
                bookmarks: false,
                snippets: false,
                highlight_rules: false,
                mqtt: false,
                web_shortcuts: false,
            })
            .unwrap();
        assert_eq!(partial.devices.len(), 1);
        assert!(partial.snippets.is_empty());
        assert_eq!(partial.included_sections, Some(vec!["devices".to_string()]));

        // Full export for testing selective overwrite import
        let full = src.export_team_bundle().unwrap();

        // Destination already has same-name device with its OWN local password & local snippet
        let dst_dir = tempdir().unwrap();
        let dst = Storage::open(dst_dir.path()).unwrap();
        let local_dev = dst
            .create_device(CreateDeviceInput {
                name: "robot-alpha".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "192.168.10.100".into(),
                port: Some(22),
                username: Some("olduser".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("local-keep-me".into()),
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
            })
            .unwrap();
        dst.upsert_snippet(Some("sn-local".into()), "本机私有命令", "echo keep-local", "")
            .unwrap();

        // Overwrite devices ONLY, leaving snippets UNCHECKED
        let report = dst
            .import_team_bundle_with_options(
                full,
                BundleImportOptions {
                    sections: BundleSections {
                        devices: true,
                        bookmarks: false,
                        snippets: false,
                        highlight_rules: false,
                        mqtt: false,
                        web_shortcuts: false,
                    },
                    mode: BundleImportMode::Overwrite,
                },
            )
            .unwrap();
        assert_eq!(report.devices_updated, 1);
        assert_eq!(report.snippets_imported, 0);

        // Device host/username updated, local password preserved!
        let updated = dst.get_device(&local_dev.id).unwrap();
        assert_eq!(updated.host, "192.168.10.200");
        assert_eq!(updated.username, "robot");
        assert_eq!(
            dst.get_device_secret(&local_dev.id, "password")
                .unwrap()
                .as_deref(),
            Some("local-keep-me")
        );

        // Unchecked snippets were NOT touched or replaced!
        let dst_snippets = dst.list_snippets().unwrap();
        assert!(dst_snippets.iter().any(|s| s.id == "sn-local"));
        assert!(!dst_snippets.iter().any(|s| s.id == "sn-bundle"));

        // Verify cloning a device copies its encrypted password seamlessly
        let cloned = dst
            .create_device(CreateDeviceInput {
                name: "robot-alpha 副本".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: Some(updated.group_id.clone()),
                favorite: None,
                host: "192.168.10.201".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: Some(local_dev.id.clone()),
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: Some(src_dev.log_root),
                default_dir: Some(src_dev.default_dir),
                web_port: updated.web_port,
                notes: None,
            })
            .unwrap();
        assert!(cloned.has_secret);
        assert_eq!(
            dst.get_device_secret(&cloned.id, "password")
                .unwrap()
                .as_deref(),
            Some("local-keep-me")
        );
    }

    #[test]
    fn bundle_exports_and_imports_web_shortcuts_with_device_remap() {
        let src_dir = tempdir().unwrap();
        let src = Storage::open(src_dir.path()).unwrap();
        let src_dev = src
            .create_device(CreateDeviceInput {
                name: "robot-web".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.10".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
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
            })
            .unwrap();

        src.upsert_web_shortcut(crate::storage::models::UpsertWebShortcutInput {
            id: Some("ws-global".into()),
            device_id: None,
            label: "通用控制台".into(),
            scheme: Some("http".into()),
            host: Some("127.0.0.1".into()),
            port: 8080,
            path: Some("/".into()),
            sort_order: Some(0),
        })
        .unwrap();
        src.upsert_web_shortcut(crate::storage::models::UpsertWebShortcutInput {
            id: Some("ws-cam".into()),
            device_id: Some(src_dev.id.clone()),
            label: "前视相机".into(),
            scheme: Some("http".into()),
            host: Some("192.168.123.18".into()),
            port: 80,
            path: Some("/live".into()),
            sort_order: Some(1),
        })
        .unwrap();

        let bundle = src.export_team_bundle().unwrap();
        assert_eq!(bundle.web_shortcuts.len(), 2);

        let dst_dir = tempdir().unwrap();
        let dst = Storage::open(dst_dir.path()).unwrap();
        let dst_dev = dst
            .create_device(CreateDeviceInput {
                name: "robot-web".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.10".into(),
                port: Some(22),
                username: Some("robot".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: None,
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
            })
            .unwrap();

        let report = dst
            .import_team_bundle_with_options(
                bundle,
                BundleImportOptions {
                    sections: BundleSections::default(),
                    mode: BundleImportMode::Merge,
                },
            )
            .unwrap();
        assert_eq!(report.web_shortcuts_imported, 2);

        let imported = dst.list_web_shortcuts().unwrap();
        assert_eq!(imported.len(), 2);
        let global = imported.iter().find(|s| s.label == "通用控制台").unwrap();
        assert!(global.device_id.is_none());
        let cam = imported.iter().find(|s| s.label == "前视相机").unwrap();
        assert_eq!(cam.device_id.as_deref(), Some(dst_dev.id.as_str()));
        assert_eq!(cam.host, "192.168.123.18");
    }
}
