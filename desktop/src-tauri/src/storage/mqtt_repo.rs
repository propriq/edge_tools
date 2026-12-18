use crate::error::{AppError, AppResult};
use crate::storage::db::{mqtt_broker_secret_key, Storage};
use crate::storage::models::*;
use rusqlite::{params, OptionalExtension};
use uuid::Uuid;

impl Storage {
    // ------------------------------------------------------------------
    // MQTT Brokers, Per-Device Profiles & Subscription Groups
    // ------------------------------------------------------------------

    pub fn list_mqtt_brokers(&self) -> AppResult<Vec<MqttBrokerRecord>> {
        let conn = self.lock_conn()?;
        let secret_keys = self.list_secret_keys_locked(&conn)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, host, port, client_id, protocol_version, transport, ws_path,
                    username, use_tls, tls_insecure, ca_cert_path, client_cert_path, client_key_path,
                    via_device_ssh, keep_alive_secs, clean_session, is_default, created_at, updated_at
             FROM mqtt_brokers
             ORDER BY created_at ASC, name ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let has_password = secret_keys.contains(&mqtt_broker_secret_key(&id));
                let raw_proto: String = row.get(5)?;
                let raw_transport: String = row.get(6)?;
                let raw_ws_path: String = row.get(7)?;
                let use_tls_col = row.get::<_, i64>(9)? != 0;
                let transport = normalize_mqtt_transport(Some(&raw_transport), use_tls_col);
                let use_tls = transport == "tls" || transport == "wss";
                Ok(MqttBrokerRecord {
                    id,
                    name: row.get(1)?,
                    host: row.get(2)?,
                    port: row.get::<_, i64>(3)?.clamp(1, 65535) as u16,
                    client_id: row.get(4)?,
                    protocol_version: normalize_mqtt_protocol(Some(&raw_proto)),
                    transport,
                    ws_path: normalize_mqtt_ws_path(Some(&raw_ws_path)),
                    username: row.get(8)?,
                    has_password,
                    use_tls,
                    tls_insecure: row.get::<_, i64>(10)? != 0,
                    ca_cert_path: row.get(11)?,
                    client_cert_path: row.get(12)?,
                    client_key_path: row.get(13)?,
                    via_device_ssh: row.get::<_, i64>(14)? != 0,
                    keep_alive_secs: row.get::<_, i64>(15)?.clamp(5, 3600) as u16,
                    clean_session: row.get::<_, i64>(16)? != 0,
                    is_default: row.get::<_, i64>(17)? != 0,
                    created_at: row.get(18)?,
                    updated_at: row.get(19)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_default_mqtt_broker_id(&self) -> AppResult<Option<String>> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id FROM mqtt_brokers ORDER BY is_default DESC, created_at ASC, name ASC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn get_mqtt_broker(&self, id: &str) -> AppResult<MqttBrokerRecord> {
        let conn = self.lock_conn()?;
        let secret_keys = self.list_secret_keys_locked(&conn)?;
        conn.query_row(
            "SELECT id, name, host, port, client_id, protocol_version, transport, ws_path,
                    username, use_tls, tls_insecure, ca_cert_path, client_cert_path, client_key_path,
                    via_device_ssh, keep_alive_secs, clean_session, is_default, created_at, updated_at
             FROM mqtt_brokers WHERE id = ?1",
            [id],
            |row| {
                let bid: String = row.get(0)?;
                let has_password = secret_keys.contains(&mqtt_broker_secret_key(&bid));
                let raw_proto: String = row.get(5)?;
                let raw_transport: String = row.get(6)?;
                let raw_ws_path: String = row.get(7)?;
                let use_tls_col = row.get::<_, i64>(9)? != 0;
                let transport = normalize_mqtt_transport(Some(&raw_transport), use_tls_col);
                let use_tls = transport == "tls" || transport == "wss";
                Ok(MqttBrokerRecord {
                    id: bid,
                    name: row.get(1)?,
                    host: row.get(2)?,
                    port: row.get::<_, i64>(3)?.clamp(1, 65535) as u16,
                    client_id: row.get(4)?,
                    protocol_version: normalize_mqtt_protocol(Some(&raw_proto)),
                    transport,
                    ws_path: normalize_mqtt_ws_path(Some(&raw_ws_path)),
                    username: row.get(8)?,
                    has_password,
                    use_tls,
                    tls_insecure: row.get::<_, i64>(10)? != 0,
                    ca_cert_path: row.get(11)?,
                    client_cert_path: row.get(12)?,
                    client_key_path: row.get(13)?,
                    via_device_ssh: row.get::<_, i64>(14)? != 0,
                    keep_alive_secs: row.get::<_, i64>(15)?.clamp(5, 3600) as u16,
                    clean_session: row.get::<_, i64>(16)? != 0,
                    is_default: row.get::<_, i64>(17)? != 0,
                    created_at: row.get(18)?,
                    updated_at: row.get(19)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("MQTT Broker {id} 不存在")))
    }

    pub fn get_mqtt_broker_password(&self, broker_id: &str) -> AppResult<Option<String>> {
        let conn = self.lock_conn()?;
        self.get_secret_locked(&conn, &mqtt_broker_secret_key(broker_id))
    }

    pub fn upsert_mqtt_broker(&self, input: UpsertMqttBrokerInput) -> AppResult<MqttBrokerRecord> {
        let name = input.name.trim();
        let host = input.host.trim();
        if name.is_empty() {
            return Err(AppError::InvalidInput("Broker 名称不能为空".into()));
        }
        if host.is_empty() {
            return Err(AppError::InvalidInput("Broker 主机地址不能为空".into()));
        }
        let port = input.port.unwrap_or(1883);
        if port == 0 {
            return Err(AppError::InvalidInput("Broker 端口无效".into()));
        }
        let client_id = input.client_id.unwrap_or_default().trim().to_string();
        let protocol_version = normalize_mqtt_protocol(input.protocol_version.as_deref());
        let transport =
            normalize_mqtt_transport(input.transport.as_deref(), input.use_tls.unwrap_or(false));
        let use_tls = transport == "tls" || transport == "wss";
        let ws_path = normalize_mqtt_ws_path(input.ws_path.as_deref());
        let username = input.username.unwrap_or_default().trim().to_string();
        let tls_insecure = input.tls_insecure.unwrap_or(false);
        let ca_cert_path = input.ca_cert_path.unwrap_or_default().trim().to_string();
        let client_cert_path = input.client_cert_path.unwrap_or_default().trim().to_string();
        let client_key_path = input.client_key_path.unwrap_or_default().trim().to_string();
        let via_device_ssh = input.via_device_ssh.unwrap_or(false);
        let keep_alive_secs = input.keep_alive_secs.unwrap_or(30).clamp(5, 3600);
        let clean_session = input.clean_session.unwrap_or(true);
        let now = chrono::Utc::now().to_rfc3339();

        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("mqb-{}", Uuid::new_v4().simple()));

        {
            let mut conn = self.lock_conn()?;
            let tx = conn.transaction()?;

            let existing_default: Option<bool> = tx
                .query_row(
                    "SELECT is_default != 0 FROM mqtt_brokers WHERE id = ?1",
                    [&id],
                    |row| row.get(0),
                )
                .optional()?;
            let has_other_default: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE id != ?1 AND is_default != 0)",
                [&id],
                |row| row.get(0),
            )?;
            let has_other_broker: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE id != ?1)",
                [&id],
                |row| row.get(0),
            )?;
            let final_is_default = match input.is_default {
                Some(true) => true,
                Some(false) => !has_other_broker,
                None => existing_default.unwrap_or(!has_other_default),
            };
            if final_is_default {
                tx.execute(
                    "UPDATE mqtt_brokers SET is_default = 0 WHERE id != ?1",
                    [&id],
                )?;
            }

            tx.execute(
                "INSERT INTO mqtt_brokers
                    (id, name, host, port, client_id, protocol_version, transport, ws_path,
                     username, use_tls, tls_insecure, ca_cert_path, client_cert_path, client_key_path,
                     via_device_ssh, keep_alive_secs, clean_session, is_default, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?19)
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
                    updated_at = excluded.updated_at",
                params![
                    id,
                    name,
                    host,
                    i64::from(port),
                    client_id,
                    protocol_version,
                    transport,
                    ws_path,
                    username,
                    i64::from(use_tls),
                    i64::from(tls_insecure),
                    ca_cert_path,
                    client_cert_path,
                    client_key_path,
                    i64::from(via_device_ssh),
                    i64::from(keep_alive_secs),
                    i64::from(clean_session),
                    i64::from(final_is_default),
                    now
                ],
            )?;

            // Invariant: whenever at least one broker exists, exactly one is default.
            let has_any_default: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE is_default != 0)",
                [],
                |row| row.get(0),
            )?;
            if !has_any_default {
                tx.execute(
                    "UPDATE mqtt_brokers
                        SET is_default = 1
                      WHERE id = (
                          SELECT id FROM mqtt_brokers
                           ORDER BY CASE WHEN id = ?1 THEN 1 ELSE 0 END ASC, created_at ASC, name ASC
                           LIMIT 1
                      )",
                    [&id],
                )?;
            }

            let skey = mqtt_broker_secret_key(&id);
            if input.clear_password.unwrap_or(false) {
                tx.execute("DELETE FROM device_secrets WHERE secret_key = ?1", [&skey])?;
            } else if let Some(pw) = input.password {
                if !pw.is_empty() {
                    self.set_secret_locked(&tx, &skey, "mqtt_password", &pw)?;
                }
            }
            tx.commit()?;
        }

        self.get_mqtt_broker(&id)
    }

    pub fn set_default_mqtt_broker(&self, id: &str) -> AppResult<Vec<MqttBrokerRecord>> {
        {
            let mut conn = self.lock_conn()?;
            let tx = conn.transaction()?;
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mqtt_brokers WHERE id = ?1)",
                [id],
                |row| row.get(0),
            )?;
            if !exists {
                return Err(AppError::NotFound(format!("MQTT Broker {id} 不存在")));
            }
            tx.execute(
                "UPDATE mqtt_brokers SET is_default = CASE WHEN id = ?1 THEN 1 ELSE 0 END",
                [id],
            )?;
            tx.commit()?;
        }
        self.list_mqtt_brokers()
    }

    pub fn delete_mqtt_broker(&self, id: &str) -> AppResult<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM mqtt_brokers WHERE id = ?1", [id])?;
        tx.execute(
            "DELETE FROM device_secrets WHERE secret_key = ?1",
            [mqtt_broker_secret_key(id)],
        )?;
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
        tx.commit()?;
        Ok(())
    }

    pub fn get_device_mqtt_profile(&self, device_id: &str) -> AppResult<DeviceMqttProfile> {
        let conn = self.lock_conn()?;
        let existing = conn
            .query_row(
                "SELECT device_id, broker_id, client_id, updated_at FROM device_mqtt_profiles WHERE device_id = ?1",
                [device_id],
                |row| {
                    Ok(DeviceMqttProfile {
                        device_id: row.get(0)?,
                        broker_id: row.get(1)?,
                        client_id: row.get(2)?,
                        updated_at: row.get(3)?,
                    })
                },
            )
            .optional()?;

        Ok(existing.unwrap_or_else(|| DeviceMqttProfile {
            device_id: device_id.to_string(),
            broker_id: None,
            client_id: String::new(),
            updated_at: String::new(),
        }))
    }

    pub fn save_device_mqtt_profile(
        &self,
        device_id: &str,
        broker_id: Option<String>,
        client_id: Option<String>,
    ) -> AppResult<DeviceMqttProfile> {
        let now = chrono::Utc::now().to_rfc3339();
        let cid = client_id.unwrap_or_default().trim().to_string();
        let clean_broker = broker_id.filter(|b| !b.trim().is_empty());
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO device_mqtt_profiles (device_id, broker_id, client_id, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(device_id) DO UPDATE SET
                broker_id = excluded.broker_id,
                client_id = excluded.client_id,
                updated_at = excluded.updated_at",
            params![device_id, clean_broker, cid, now],
        )?;
        Ok(DeviceMqttProfile {
            device_id: device_id.to_string(),
            broker_id: clean_broker,
            client_id: cid,
            updated_at: now,
        })
    }

    pub fn list_device_mqtt_subscriptions(
        &self,
        device_id: &str,
    ) -> AppResult<Vec<MqttSubscriptionRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at
             FROM device_mqtt_subscriptions
             WHERE device_id = ?1
             ORDER BY sort_order ASC, created_at ASC",
        )?;
        let rows = stmt
            .query_map([device_id], |row| {
                let raw_dir: String = row.get(4)?;
                Ok(MqttSubscriptionRecord {
                    id: row.get(0)?,
                    device_id: row.get(1)?,
                    alias: row.get(2)?,
                    topic_filter: row.get(3)?,
                    direction: normalize_mqtt_direction(Some(&raw_dir)),
                    qos: row.get::<_, i64>(5)?.clamp(0, 2) as u8,
                    color: row.get(6)?,
                    enabled: row.get::<_, i64>(7)? != 0,
                    sort_order: row.get(8)?,
                    created_at: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_all_mqtt_subscriptions(&self) -> AppResult<Vec<MqttSubscriptionRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at
             FROM device_mqtt_subscriptions
             ORDER BY device_id ASC, sort_order ASC, created_at ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let raw_dir: String = row.get(4)?;
                Ok(MqttSubscriptionRecord {
                    id: row.get(0)?,
                    device_id: row.get(1)?,
                    alias: row.get(2)?,
                    topic_filter: row.get(3)?,
                    direction: normalize_mqtt_direction(Some(&raw_dir)),
                    qos: row.get::<_, i64>(5)?.clamp(0, 2) as u8,
                    color: row.get(6)?,
                    enabled: row.get::<_, i64>(7)? != 0,
                    sort_order: row.get(8)?,
                    created_at: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn upsert_mqtt_subscription(
        &self,
        input: UpsertMqttSubscriptionInput,
    ) -> AppResult<MqttSubscriptionRecord> {
        let topic_filter = input.topic_filter.trim().to_string();
        if topic_filter.is_empty() {
            return Err(AppError::InvalidInput("订阅 Topic 不能为空".into()));
        }
        let alias = input.alias.unwrap_or_default().trim().to_string();
        let direction = normalize_mqtt_direction(input.direction.as_deref());
        let qos = input.qos.unwrap_or(0).min(2);
        let color = input
            .color
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| {
                if direction == "down" {
                    "#3b6ff0".into()
                } else {
                    "#11847b".into()
                }
            });
        let enabled = input.enabled.unwrap_or(true);
        let now = chrono::Utc::now().to_rfc3339();

        let conn = self.lock_conn()?;
        if let Some(existing_id) = input.id.filter(|s| !s.trim().is_empty()) {
            let changed = conn.execute(
                "UPDATE device_mqtt_subscriptions
                 SET alias = ?1, topic_filter = ?2, direction = ?3, qos = ?4, color = ?5, enabled = ?6
                 WHERE id = ?7 AND device_id = ?8",
                params![
                    alias,
                    topic_filter,
                    direction,
                    i64::from(qos),
                    color,
                    i64::from(enabled),
                    existing_id,
                    input.device_id
                ],
            )?;
            if changed > 0 {
                return conn
                    .query_row(
                        "SELECT id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at
                         FROM device_mqtt_subscriptions WHERE id = ?1",
                        [&existing_id],
                        |row| {
                            let raw_dir: String = row.get(4)?;
                            Ok(MqttSubscriptionRecord {
                                id: row.get(0)?,
                                device_id: row.get(1)?,
                                alias: row.get(2)?,
                                topic_filter: row.get(3)?,
                                direction: normalize_mqtt_direction(Some(&raw_dir)),
                                qos: row.get::<_, i64>(5)?.clamp(0, 2) as u8,
                                color: row.get(6)?,
                                enabled: row.get::<_, i64>(7)? != 0,
                                sort_order: row.get(8)?,
                                created_at: row.get(9)?,
                            })
                        },
                    )
                    .map_err(Into::into);
            }
        }

        let max_order: i32 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) FROM device_mqtt_subscriptions WHERE device_id = ?1",
            [&input.device_id],
            |r| r.get(0),
        )?;
        let id = format!("mqs-{}", Uuid::new_v4().simple());
        conn.execute(
            "INSERT INTO device_mqtt_subscriptions
                (id, device_id, alias, topic_filter, direction, qos, color, enabled, sort_order, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                id,
                input.device_id,
                alias,
                topic_filter,
                direction,
                i64::from(qos),
                color,
                i64::from(enabled),
                max_order + 1,
                now
            ],
        )?;
        Ok(MqttSubscriptionRecord {
            id,
            device_id: input.device_id,
            alias,
            topic_filter,
            direction,
            qos,
            color,
            enabled,
            sort_order: max_order + 1,
            created_at: now,
        })
    }

    pub fn delete_mqtt_subscription(&self, device_id: &str, sub_id: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM device_mqtt_subscriptions WHERE id = ?1 AND device_id = ?2",
            params![sub_id, device_id],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mqtt_broker_encrypts_password_and_isolates_device_subscriptions() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let dev_a = store
            .create_device(CreateDeviceInput {
                name: "robot-01".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.0.1.6".into(),
                port: Some(22),
                username: Some("root".into()),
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
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let broker = store
            .upsert_mqtt_broker(UpsertMqttBrokerInput {
                id: None,
                name: "公网测试 Broker".into(),
                host: "10.0.0.108".into(),
                port: Some(1883),
                client_id: Some("edge-debugger-01".into()),
                protocol_version: Some("5.0".into()),
                transport: Some("wss".into()),
                ws_path: Some("/mqtt".into()),
                username: Some("robot_user".into()),
                password: Some("s3cr3t-mqtt".into()),
                clear_password: None,
                use_tls: Some(true),
                tls_insecure: Some(true),
                ca_cert_path: None,
                client_cert_path: None,
                client_key_path: None,
                via_device_ssh: Some(false),
                keep_alive_secs: Some(30),
                clean_session: Some(true),
                is_default: None,
            })
            .unwrap();

        assert!(broker.has_password);
        assert_eq!(broker.client_id, "edge-debugger-01");
        assert_eq!(broker.protocol_version, "5.0");
        assert_eq!(broker.transport, "wss");
        assert!(broker.use_tls);
        assert!(broker.tls_insecure);
        assert_eq!(
            store.get_mqtt_broker_password(&broker.id).unwrap().as_deref(),
            Some("s3cr3t-mqtt")
        );

        let sub1 = store
            .upsert_mqtt_subscription(UpsertMqttSubscriptionInput {
                id: None,
                device_id: dev_a.id.clone(),
                alias: Some("主控分组".into()),
                topic_filter: "/device/acme/robot-v1/SN000001/#".into(),
                direction: Some("up".into()),
                qos: Some(0),
                color: Some("#11847b".into()),
                enabled: Some(true),
            })
            .unwrap();
        assert_eq!(sub1.alias, "主控分组");
        assert_eq!(sub1.direction, "up");
        assert_eq!(
            store.list_device_mqtt_subscriptions(&dev_a.id).unwrap().len(),
            1
        );

        store.delete_mqtt_broker(&broker.id).unwrap();
        assert!(store.get_mqtt_broker_password(&broker.id).unwrap().is_none());
    }

    #[test]
    fn mqtt_broker_default_selection_and_deletion_fallback() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let make_input = |name: &str, host: &str, is_default: Option<bool>| UpsertMqttBrokerInput {
            name: name.into(),
            host: host.into(),
            port: Some(1883),
            is_default,
            ..Default::default()
        };

        // First created broker becomes default automatically
        let a = store
            .upsert_mqtt_broker(make_input("Broker A", "10.0.0.1", None))
            .unwrap();
        assert!(a.is_default);
        assert_eq!(
            store.get_default_mqtt_broker_id().unwrap().as_deref(),
            Some(a.id.as_str())
        );

        // Creating a second broker without setting default keeps A as default
        let b = store
            .upsert_mqtt_broker(make_input("Broker B", "10.0.0.2", Some(false)))
            .unwrap();
        assert!(!b.is_default);
        assert!(store.get_mqtt_broker(&a.id).unwrap().is_default);

        // Switching default explicitly moves default marker to B
        let after_switch = store.set_default_mqtt_broker(&b.id).unwrap();
        assert_eq!(after_switch.len(), 2);
        assert!(!after_switch.iter().find(|x| x.id == a.id).unwrap().is_default);
        assert!(after_switch.iter().find(|x| x.id == b.id).unwrap().is_default);
        assert_eq!(
            store.get_default_mqtt_broker_id().unwrap().as_deref(),
            Some(b.id.as_str())
        );

        // Creating a third broker with is_default = true promotes C and clears B
        let c = store
            .upsert_mqtt_broker(make_input("Broker C", "10.0.0.3", Some(true)))
            .unwrap();
        assert!(c.is_default);
        assert!(!store.get_mqtt_broker(&b.id).unwrap().is_default);

        // Deleting current default promotes earliest remaining broker to default
        store.delete_mqtt_broker(&c.id).unwrap();
        let remaining = store.list_mqtt_brokers().unwrap();
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining.iter().filter(|x| x.is_default).count(), 1);
        assert_eq!(
            store.get_default_mqtt_broker_id().unwrap().as_deref(),
            Some(a.id.as_str())
        );

        // Setting default on a non-existent broker returns NotFound
        assert!(matches!(
            store.set_default_mqtt_broker("mqb-missing"),
            Err(AppError::NotFound(_))
        ));
    }
}
