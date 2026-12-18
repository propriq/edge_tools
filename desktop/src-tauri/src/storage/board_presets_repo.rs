use crate::error::{AppError, AppResult};
use crate::storage::db::{board_preset_secret_key, Storage};
use crate::storage::migrations::insert_default_board_presets;
use crate::storage::models::{BoardPresetRecord, UpsertBoardPresetInput};
use rusqlite::{params, OptionalExtension};
use uuid::Uuid;

impl Storage {
    pub fn list_board_presets(&self) -> AppResult<Vec<BoardPresetRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, role, host, port, username, log_root, default_dir, note, sort_order, created_at, updated_at
             FROM board_presets
             ORDER BY sort_order ASC, created_at ASC, role ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
            ))
        })?;

        let mut list = Vec::new();
        for item in rows {
            let (
                id,
                role,
                host,
                port,
                username,
                log_root,
                default_dir,
                note,
                sort_order,
                created_at,
                updated_at,
            ) = item?;
            let secret_key = board_preset_secret_key(&id);
            let password = match self.get_secret_locked(&conn, &secret_key) {
                Ok(val) => val.unwrap_or_default(),
                Err(err) => {
                    tracing::warn!(preset_id = %id, error = %err, "板卡预置密码解密失败，已回退为空");
                    String::new()
                }
            };
            list.push(BoardPresetRecord {
                id,
                role,
                host,
                port: u16::try_from(port).unwrap_or(22).max(1),
                username,
                password,
                log_root,
                default_dir,
                note,
                sort_order,
                created_at,
                updated_at,
            });
        }
        Ok(list)
    }

    pub fn upsert_board_preset(
        &self,
        input: UpsertBoardPresetInput,
    ) -> AppResult<BoardPresetRecord> {
        let role = input.role.trim().to_string();
        let host = input.host.trim().to_string();
        let username = input.username.trim().to_string();
        if role.is_empty() {
            return Err(AppError::InvalidInput("请填写板卡名称".into()));
        }
        if host.is_empty() {
            return Err(AppError::InvalidInput("请填写板卡内网 IP 或主机地址".into()));
        }
        let username = if username.is_empty() {
            "root".to_string()
        } else {
            username
        };
        let port = input.port.unwrap_or(22);
        if port == 0 {
            return Err(AppError::InvalidInput("SSH 端口号必须在 1~65535 之间".into()));
        }
        let log_root = input.log_root.unwrap_or_default().trim().to_string();
        let default_dir = input.default_dir.unwrap_or_default().trim().to_string();
        let note = input.note.unwrap_or_default().trim().to_string();

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().to_rfc3339();
        let requested_id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let existing_meta: Option<(i64, String)> = if let Some(ref existing_id) = requested_id {
            tx.query_row(
                "SELECT sort_order, created_at FROM board_presets WHERE id = ?1",
                [existing_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
        } else {
            None
        };

        let id = requested_id.unwrap_or_else(|| format!("bp-{}", Uuid::new_v4()));
        let (sort_order, created_at) = match existing_meta {
            Some((cur_order, cur_created)) => (input.sort_order.unwrap_or(cur_order), cur_created),
            None => {
                let next_order = match input.sort_order {
                    Some(ord) => ord,
                    None => {
                        let max_order: i64 = tx
                            .query_row(
                                "SELECT COALESCE(MAX(sort_order), -1) FROM board_presets",
                                [],
                                |r| r.get(0),
                            )
                            .unwrap_or(-1);
                        max_order + 1
                    }
                };
                (next_order, now.clone())
            }
        };

        tx.execute(
            "INSERT INTO board_presets
                (id, role, host, port, username, log_root, default_dir, note, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                role = excluded.role,
                host = excluded.host,
                port = excluded.port,
                username = excluded.username,
                log_root = excluded.log_root,
                default_dir = excluded.default_dir,
                note = excluded.note,
                sort_order = excluded.sort_order,
                updated_at = excluded.updated_at",
            params![
                id,
                role,
                host,
                i64::from(port),
                username,
                log_root,
                default_dir,
                note,
                sort_order,
                created_at,
                now
            ],
        )?;

        let secret_key = board_preset_secret_key(&id);
        let final_password = match input.password {
            Some(pw) => {
                if pw.is_empty() {
                    self.delete_secret_locked(&tx, &secret_key)?;
                    String::new()
                } else {
                    self.set_secret_locked(&tx, &secret_key, "board_preset_password", &pw)?;
                    pw
                }
            }
            None => match self.get_secret_locked(&tx, &secret_key) {
                Ok(val) => val.unwrap_or_default(),
                Err(err) => {
                    tracing::warn!(preset_id = %id, error = %err, "读取板卡预置旧密码失败");
                    String::new()
                }
            },
        };

        tx.commit()?;

        Ok(BoardPresetRecord {
            id,
            role,
            host,
            port,
            username,
            password: final_password,
            log_root,
            default_dir,
            note,
            sort_order,
            created_at,
            updated_at: now,
        })
    }

    pub fn delete_board_preset(&self, id: &str) -> AppResult<()> {
        let clean_id = id.trim();
        if clean_id.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM board_presets WHERE id = ?1", [clean_id])?;
        let secret_key = board_preset_secret_key(clean_id);
        self.delete_secret_locked(&tx, &secret_key)?;
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_board_presets(&self, ids: &[String]) -> AppResult<Vec<BoardPresetRecord>> {
        {
            let mut conn = self.lock_conn()?;
            let tx = conn.transaction()?;
            let now = chrono::Utc::now().to_rfc3339();
            let mut ordered: Vec<String> = Vec::with_capacity(ids.len());
            let mut seen = std::collections::HashSet::new();
            for raw in ids {
                let clean = raw.trim();
                if !clean.is_empty() && seen.insert(clean.to_string()) {
                    ordered.push(clean.to_string());
                }
            }
            // Append any presets not present in `ids` (e.g. concurrently created) so sort_order stays unique
            {
                let mut stmt = tx.prepare(
                    "SELECT id FROM board_presets ORDER BY sort_order ASC, created_at ASC, role ASC",
                )?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                for row in rows.flatten() {
                    if seen.insert(row.clone()) {
                        ordered.push(row);
                    }
                }
            }
            for (idx, id) in ordered.iter().enumerate() {
                tx.execute(
                    "UPDATE board_presets SET sort_order = ?1, updated_at = ?2 WHERE id = ?3",
                    params![idx as i64, &now, id],
                )?;
            }
            tx.commit()?;
        }
        self.list_board_presets()
    }

    pub fn reset_default_board_presets(&self) -> AppResult<Vec<BoardPresetRecord>> {
        {
            let conn = self.lock_conn()?;
            insert_default_board_presets(&conn)?;
        }
        self.list_board_presets()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn board_presets_seed_crud_encrypt_password_and_reorder() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();

        // Seeded defaults on fresh DB
        let initial = storage.list_board_presets().unwrap();
        assert_eq!(initial.len(), 3);
        assert_eq!(initial[0].role, "Unitree");
        assert_eq!(initial[1].role, "Orin");
        assert_eq!(initial[2].role, "ERC");

        // Create custom preset with password stored encrypted in device_secrets
        let created = storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "RK3588".into(),
                host: "192.168.10.20".into(),
                port: Some(2222),
                username: "firefly".into(),
                password: Some("rk-pass-123".into()),
                log_root: Some("/var/log/rk".into()),
                default_dir: Some("/home/firefly/ws".into()),
                note: Some("视觉算力板".into()),
                sort_order: None,
            })
            .unwrap();
        assert_eq!(created.port, 2222);
        assert_eq!(created.password, "rk-pass-123");

        // Raw SQLite payload in device_secrets must be encrypted (not plaintext)
        {
            let conn = storage.lock_conn().unwrap();
            let raw_payload: String = conn
                .query_row(
                    "SELECT encrypted_payload FROM device_secrets WHERE secret_key = ?1",
                    [board_preset_secret_key(&created.id)],
                    |r| r.get(0),
                )
                .unwrap();
            assert_ne!(raw_payload, "rk-pass-123");
            assert!(raw_payload.starts_with("gAAAAA"));
        }

        // Updating without password preserves existing password
        let updated = storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: Some(created.id.clone()),
                role: "RK3588-Pro".into(),
                host: "192.168.10.21".into(),
                port: Some(22),
                username: "firefly".into(),
                password: None,
                log_root: Some("/var/log/rk".into()),
                default_dir: Some("/home/firefly/ws".into()),
                note: Some("更新备注".into()),
                sort_order: None,
            })
            .unwrap();
        assert_eq!(updated.role, "RK3588-Pro");
        assert_eq!(updated.password, "rk-pass-123");

        // Reorder puts custom preset first
        let reordered = storage
            .reorder_board_presets(&[
                created.id.clone(),
                initial[0].id.clone(),
                initial[1].id.clone(),
                initial[2].id.clone(),
            ])
            .unwrap();
        assert_eq!(reordered[0].id, created.id);

        // Clearing password removes secret from device_secrets
        let cleared = storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: Some(created.id.clone()),
                role: "RK3588-Pro".into(),
                host: "192.168.10.21".into(),
                port: Some(22),
                username: "firefly".into(),
                password: Some(String::new()),
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .unwrap();
        assert!(cleared.password.is_empty());

        // Deleting a default and calling reset restores it without touching custom presets
        storage.delete_board_preset(&initial[0].id).unwrap();
        let after_del = storage.list_board_presets().unwrap();
        assert!(!after_del.iter().any(|p| p.id == initial[0].id));

        let restored = storage.reset_default_board_presets().unwrap();
        assert!(restored.iter().any(|p| p.id == initial[0].id));
        assert!(restored.iter().any(|p| p.id == created.id));
    }

    #[test]
    fn board_presets_validation_debug_masking_reset_order_and_no_reseed_after_delete() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();

        // Validation rejects empty role, empty host, or port 0
        assert!(storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "   ".into(),
                host: "10.0.0.1".into(),
                port: Some(22),
                username: "root".into(),
                password: None,
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .is_err());
        assert!(storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "Board".into(),
                host: "".into(),
                port: Some(22),
                username: "root".into(),
                password: None,
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .is_err());
        assert!(storage
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "Board".into(),
                host: "10.0.0.1".into(),
                port: Some(0),
                username: "root".into(),
                password: None,
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .is_err());

        // Debug representation must never leak plaintext password
        let input = UpsertBoardPresetInput {
            id: None,
            role: "CustomA".into(),
            host: "10.0.0.11".into(),
            port: Some(22),
            username: "ops".into(),
            password: Some("ultra-secret-pw".into()),
            log_root: None,
            default_dir: None,
            note: None,
            sort_order: None,
        };
        assert!(!format!("{input:?}").contains("ultra-secret-pw"));
        let custom_a = storage.upsert_board_preset(input).unwrap();
        assert!(!format!("{custom_a:?}").contains("ultra-secret-pw"));

        // Delete all seeded defaults, verify secret cleanup, and verify reopen does not re-seed
        for p in storage.list_board_presets().unwrap() {
            storage.delete_board_preset(&p.id).unwrap();
        }
        assert!(storage.list_board_presets().unwrap().is_empty());
        {
            let conn = storage.lock_conn().unwrap();
            let leftover: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM device_secrets WHERE secret_key LIKE 'board_preset:%:password'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(leftover, 0);
        }
        drop(storage);

        let reopened = Storage::open(dir.path()).unwrap();
        assert!(reopened.list_board_presets().unwrap().is_empty());

        // Add two custom presets then restore defaults: defaults append cleanly after customs (no zipper interleave)
        let c1 = reopened
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "C1".into(),
                host: "10.0.1.1".into(),
                port: Some(22),
                username: "root".into(),
                password: None,
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .unwrap();
        let c2 = reopened
            .upsert_board_preset(UpsertBoardPresetInput {
                id: None,
                role: "C2".into(),
                host: "10.0.1.2".into(),
                port: Some(22),
                username: "root".into(),
                password: None,
                log_root: None,
                default_dir: None,
                note: None,
                sort_order: None,
            })
            .unwrap();

        let restored = reopened.reset_default_board_presets().unwrap();
        let roles: Vec<&str> = restored.iter().map(|p| p.role.as_str()).collect();
        assert_eq!(roles, vec!["C1", "C2", "Unitree", "Orin", "ERC"]);

        // Partial reorder places omitted items cleanly at the end without sort_order collision
        let partial_reordered = reopened
            .reorder_board_presets(&[c2.id.clone(), c1.id.clone()])
            .unwrap();
        assert_eq!(partial_reordered[0].id, c2.id);
        assert_eq!(partial_reordered[1].id, c1.id);
        assert_eq!(partial_reordered.len(), 5);
        assert_eq!(
            partial_reordered.iter().map(|p| p.sort_order).collect::<Vec<_>>(),
            vec![0, 1, 2, 3, 4]
        );
    }
}
