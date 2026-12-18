use crate::error::{AppError, AppResult};
use crate::storage::db::Storage;
use crate::storage::models::{UpsertWebShortcutInput, WebShortcutRecord};
use crate::tunnel::{normalize_web_path, normalize_web_scheme};
use rusqlite::params;
use uuid::Uuid;

impl Storage {
    pub fn list_web_shortcuts(&self) -> AppResult<Vec<WebShortcutRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, device_id, label, scheme, host, port, path, sort_order, created_at
             FROM web_shortcuts
             ORDER BY sort_order ASC, created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(WebShortcutRecord {
                id: r.get(0)?,
                device_id: r.get(1)?,
                label: r.get(2)?,
                scheme: r.get(3)?,
                host: r.get(4)?,
                port: r.get::<_, i64>(5)?.clamp(1, 65535) as u16,
                path: r.get(6)?,
                sort_order: r.get(7)?,
                created_at: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_web_shortcut(
        &self,
        input: UpsertWebShortcutInput,
    ) -> AppResult<WebShortcutRecord> {
        let label = input.label.trim();
        if label.is_empty() {
            return Err(AppError::InvalidInput("网页收藏名称不能为空".into()));
        }
        if input.port == 0 {
            return Err(AppError::InvalidInput("端口号必须在 1 - 65535 之间".into()));
        }

        let id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("ws-{}", Uuid::new_v4().simple()));
        let device_id = input
            .device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let scheme = normalize_web_scheme(input.scheme.as_deref());
        let host = input
            .host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("127.0.0.1")
            .to_string();
        let path = normalize_web_path(input.path.as_deref());
        let now = chrono::Utc::now().to_rfc3339();

        let conn = self.lock_conn()?;
        if let Some(ref did) = device_id {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM devices WHERE id = ?1)",
                [did],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(AppError::NotFound(format!("绑定设备不存在: {did}")));
            }
        }

        let sort_order = match input.sort_order {
            Some(v) => v,
            None => conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM web_shortcuts",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0),
        };

        conn.execute(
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
                sort_order = excluded.sort_order",
            params![
                &id,
                &device_id,
                label,
                &scheme,
                &host,
                i64::from(input.port),
                &path,
                sort_order,
                &now,
            ],
        )?;

        Ok(WebShortcutRecord {
            id,
            device_id,
            label: label.to_string(),
            scheme,
            host,
            port: input.port,
            path,
            sort_order,
            created_at: now,
        })
    }

    pub fn delete_web_shortcut(&self, id: &str) -> AppResult<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM web_shortcuts WHERE id = ?1", [id])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::CreateDeviceInput;
    use tempfile::tempdir;

    #[test]
    fn web_shortcuts_crud_and_device_cascade_delete() {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path()).unwrap();

        let dev = store
            .create_device(CreateDeviceInput {
                name: "robot-cam-01".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.21".into(),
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
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let global_sc = store
            .upsert_web_shortcut(UpsertWebShortcutInput {
                id: None,
                device_id: None,
                label: "本机控制台".into(),
                scheme: Some("http".into()),
                host: Some("127.0.0.1".into()),
                port: 8080,
                path: Some("/".into()),
                sort_order: None,
            })
            .unwrap();

        let dev_sc = store
            .upsert_web_shortcut(UpsertWebShortcutInput {
                id: None,
                device_id: Some(dev.id.clone()),
                label: "前视相机".into(),
                scheme: Some("https".into()),
                host: Some("192.168.123.64".into()),
                port: 443,
                path: Some("live".into()),
                sort_order: None,
            })
            .unwrap();
        assert_eq!(dev_sc.path, "/live");
        assert_eq!(store.list_web_shortcuts().unwrap().len(), 2);

        // Deleting device cascades device-scoped shortcut while preserving global ones
        store.delete_device(&dev.id).unwrap();
        let remaining = store.list_web_shortcuts().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, global_sc.id);

        store.delete_web_shortcut(&global_sc.id).unwrap();
        assert!(store.list_web_shortcuts().unwrap().is_empty());
    }
}
