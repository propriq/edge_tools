use crate::error::{AppError, AppResult};
use crate::storage::migrations::run_migrations;
use crate::storage::secrets::SecretVault;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Storage {
    conn: Arc<Mutex<Connection>>,
    vault: SecretVault,
    db_path: PathBuf,
}

impl Storage {
    pub fn open(data_dir: &Path) -> AppResult<Self> {
        std::fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join("edge_tools_v2.db");
        let conn = Connection::open(&db_path)?;
        run_migrations(&conn)?;
        let vault = SecretVault::open(data_dir)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            vault,
            db_path,
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub(super) fn lock_conn(&self) -> AppResult<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| AppError::Storage("数据库锁已损坏".into()))
    }

    pub(crate) fn set_raw_secret(
        &self,
        secret_key: &str,
        secret_type: &str,
        plaintext: &str,
    ) -> AppResult<()> {
        let conn = self.lock_conn()?;
        self.set_secret_locked(&conn, secret_key, secret_type, plaintext)
    }

    pub(super) fn set_secret_locked(
        &self,
        conn: &Connection,
        secret_key: &str,
        secret_type: &str,
        plaintext: &str,
    ) -> AppResult<()> {
        let encrypted = self.vault.encrypt(plaintext);
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO device_secrets (secret_key, secret_type, encrypted_payload, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(secret_key) DO UPDATE SET
                secret_type = excluded.secret_type,
                encrypted_payload = excluded.encrypted_payload,
                updated_at = excluded.updated_at",
            params![secret_key, secret_type, encrypted, now],
        )?;
        Ok(())
    }

    pub(super) fn get_secret_locked(
        &self,
        conn: &Connection,
        secret_key: &str,
    ) -> AppResult<Option<String>> {
        let payload: Option<String> = conn
            .query_row(
                "SELECT encrypted_payload FROM device_secrets WHERE secret_key = ?1",
                [secret_key],
                |r| r.get(0),
            )
            .optional()?;
        match payload {
            Some(enc) => Ok(Some(self.vault.decrypt(&enc)?)),
            None => Ok(None),
        }
    }

    pub(super) fn delete_secret_locked(
        &self,
        conn: &Connection,
        secret_key: &str,
    ) -> AppResult<()> {
        conn.execute(
            "DELETE FROM device_secrets WHERE secret_key = ?1",
            [secret_key],
        )?;
        Ok(())
    }

    pub(super) fn list_secret_keys_locked(&self, conn: &Connection) -> AppResult<HashSet<String>> {
        let mut stmt = conn.prepare("SELECT secret_key FROM device_secrets")?;
        let keys = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(keys)
    }
}

pub fn mqtt_broker_secret_key(broker_id: &str) -> String {
    format!("mqtt_broker:{broker_id}:password")
}

pub fn device_secret_key(device_id: &str, kind: &str) -> String {
    format!("device:{device_id}:{kind}")
}

pub fn route_secret_key(route_id: &str, kind: &str) -> String {
    format!("route:{route_id}:{kind}")
}

pub fn board_preset_secret_key(preset_id: &str) -> String {
    format!("board_preset:{preset_id}:password")
}
