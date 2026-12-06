use crate::error::{AppError, AppResult};
use base64::engine::general_purpose::URL_SAFE;
use base64::Engine;
use fernet::Fernet;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

const LEGACY_DEFAULT_SESSION_SECRET: &str = "change-me";
const VAULT_KEY_FILENAME: &str = ".vault_key";

#[derive(Clone)]
pub struct SecretVault {
    fernet: Fernet,
}

impl SecretVault {
    /// Load or generate a persistent 32-byte encryption key inside `data_dir/.vault_key`.
    /// Uses pure-Rust Fernet (AES-128-CBC + HMAC-SHA256) so ad-hoc signed desktop builds
    /// never prompt OS Keychain dialogs while still encrypting stored credentials at rest.
    pub fn open(data_dir: &Path) -> AppResult<Self> {
        fs::create_dir_all(data_dir)?;
        let key_path = data_dir.join(VAULT_KEY_FILENAME);

        let key = if key_path.exists() {
            let content = fs::read_to_string(&key_path)?;
            let trimmed = content.trim().to_string();
            if Fernet::new(&trimmed).is_none() {
                return Err(AppError::Storage(
                    "本地密钥文件格式损坏，无法解密凭据".into(),
                ));
            }
            trimmed
        } else {
            let mut raw = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut raw);
            let encoded = URL_SAFE.encode(raw);
            write_restricted_file(&key_path, encoded.as_bytes())?;
            encoded
        };

        let fernet = Fernet::new(&key)
            .ok_or_else(|| AppError::Storage("初始化加密引擎失败".into()))?;
        Ok(Self { fernet })
    }

    pub fn from_passphrase(passphrase: &str) -> AppResult<Self> {
        let digest = Sha256::digest(passphrase.as_bytes());
        let key = URL_SAFE.encode(digest);
        let fernet = Fernet::new(&key)
            .ok_or_else(|| AppError::Storage("无法派生加密密钥".into()))?;
        Ok(Self { fernet })
    }

    pub fn encrypt(&self, plaintext: &str) -> String {
        self.fernet.encrypt(plaintext.as_bytes())
    }

    pub fn decrypt(&self, ciphertext: &str) -> AppResult<String> {
        let bytes = self
            .fernet
            .decrypt(ciphertext)
            .map_err(|_| AppError::Auth("凭据解密失败".into()))?;
        String::from_utf8(bytes).map_err(|_| AppError::Auth("凭据编码无效".into()))
    }

    /// Decodes a legacy Python `edge_tools.db` secret payload:
    /// - v1 server-mode Fernet ciphertext (`gAAAAA...`) encrypted with `sha256(session_secret)`
    /// - v1 desktop local-mode raw plaintext stored directly in `device_secrets.encrypted_payload`
    pub fn decrypt_legacy(payload: &str, session_secret: Option<&str>) -> AppResult<String> {
        if payload.starts_with("gAAAAA") {
            let secret = session_secret.unwrap_or(LEGACY_DEFAULT_SESSION_SECRET);
            if let Ok(legacy) = Self::from_passphrase(secret) {
                if let Ok(plain) = legacy.decrypt(payload) {
                    return Ok(plain);
                }
            }
        }
        Ok(payload.to_string())
    }
}

fn write_restricted_file(path: &Path, data: &[u8]) -> AppResult<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    }

    #[cfg(not(unix))]
    {
        fs::write(path, data)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn vault_roundtrip_persists_key() {
        let dir = tempdir().unwrap();
        let vault1 = SecretVault::open(dir.path()).unwrap();
        let enc = vault1.encrypt("s3cr3t-pass!");

        let vault2 = SecretVault::open(dir.path()).unwrap();
        let dec = vault2.decrypt(&enc).unwrap();
        assert_eq!(dec, "s3cr3t-pass!");
    }

    #[test]
    fn decrypts_legacy_change_me_fernet_payload() {
        let legacy = SecretVault::from_passphrase("change-me").unwrap();
        let token = legacy.encrypt("robot-ssh-password");
        let recovered = SecretVault::decrypt_legacy(&token, None).unwrap();
        assert_eq!(recovered, "robot-ssh-password");
    }
}
