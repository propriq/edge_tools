use crate::error::{AppError, AppResult};
use crate::storage::models::{BundleSecretCounts, EncryptedSecretsEnvelope};
use base64::engine::general_purpose::URL_SAFE;
use base64::Engine;
use fernet::Fernet;
use rand::RngCore;
use serde::de::DeserializeOwned;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

const LEGACY_DEFAULT_SESSION_SECRET: &str = "change-me";
const VAULT_KEY_FILENAME: &str = ".vault_key";

pub const BUNDLE_ENVELOPE_VERSION: u32 = 1;
pub const BUNDLE_KDF_NAME: &str = "pbkdf2-hmac-sha256";
pub const BUNDLE_CIPHER_NAME: &str = "fernet-aes128cbc-hmacsha256";
pub const BUNDLE_KDF_ITERATIONS: u32 = 120_000;
const BUNDLE_KDF_MIN_ITERATIONS: u32 = 10_000;
const BUNDLE_KDF_MAX_ITERATIONS: u32 = 2_000_000;
pub const MIN_BUNDLE_PASSPHRASE_CHARS: usize = 4;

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

/// Standard RFC 2898 PBKDF2-HMAC-SHA256 deriving a 32-byte key (single block, c >= 1).
fn pbkdf2_hmac_sha256_32(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if password.len() > 64 {
        key_block[..32].copy_from_slice(&Sha256::digest(password));
    } else {
        key_block[..password.len()].copy_from_slice(password);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut ipad_state = Sha256::new();
    ipad_state.update(ipad);
    let mut opad_state = Sha256::new();
    opad_state.update(opad);

    // U_1 = HMAC(password, salt || INT_32_BE(1))
    let mut inner = ipad_state.clone();
    inner.update(salt);
    inner.update(1u32.to_be_bytes());
    let inner_digest = inner.finalize();

    let mut outer = opad_state.clone();
    outer.update(inner_digest);
    let mut u: [u8; 32] = outer.finalize().into();
    let mut out = u;

    for _ in 1..iterations {
        let mut inner = ipad_state.clone();
        inner.update(u);
        let inner_digest = inner.finalize();

        let mut outer = opad_state.clone();
        outer.update(inner_digest);
        u = outer.finalize().into();

        for i in 0..32 {
            out[i] ^= u[i];
        }
    }

    out
}

/// Encrypt a serializable secret payload into a portable passphrase-protected envelope.
pub fn encrypt_bundle_envelope<T: Serialize>(
    payload: &T,
    counts: BundleSecretCounts,
    passphrase: &str,
) -> AppResult<EncryptedSecretsEnvelope> {
    let trimmed = passphrase.trim();
    if trimmed.chars().count() < MIN_BUNDLE_PASSPHRASE_CHARS {
        return Err(AppError::InvalidInput(format!(
            "备份口令至少需要 {} 个字符",
            MIN_BUNDLE_PASSPHRASE_CHARS
        )));
    }

    let json = serde_json::to_vec(payload)
        .map_err(|e| AppError::Storage(format!("序列化凭据载荷失败: {e}")))?;

    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);

    let dk = pbkdf2_hmac_sha256_32(trimmed.as_bytes(), &salt, BUNDLE_KDF_ITERATIONS);
    let key = URL_SAFE.encode(dk);
    let fernet = Fernet::new(&key)
        .ok_or_else(|| AppError::Storage("无法初始化备份加密引擎".into()))?;
    let ciphertext = fernet.encrypt(&json);

    Ok(EncryptedSecretsEnvelope {
        version: BUNDLE_ENVELOPE_VERSION,
        kdf: BUNDLE_KDF_NAME.to_string(),
        iterations: BUNDLE_KDF_ITERATIONS,
        salt: URL_SAFE.encode(salt),
        cipher: BUNDLE_CIPHER_NAME.to_string(),
        ciphertext,
        counts,
    })
}

/// Decrypt a portable passphrase-protected envelope back into its structured secret payload.
pub fn decrypt_bundle_envelope<T: DeserializeOwned>(
    envelope: &EncryptedSecretsEnvelope,
    passphrase: &str,
) -> AppResult<T> {
    let trimmed = passphrase.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("请输入导出时设置的备份口令".into()));
    }
    if envelope.version != BUNDLE_ENVELOPE_VERSION {
        return Err(AppError::InvalidInput(format!(
            "不支持的加密凭据格式版本: {}",
            envelope.version
        )));
    }
    if envelope.kdf != BUNDLE_KDF_NAME || envelope.cipher != BUNDLE_CIPHER_NAME {
        return Err(AppError::InvalidInput("不支持的加密算法参数".into()));
    }
    if envelope.iterations < BUNDLE_KDF_MIN_ITERATIONS
        || envelope.iterations > BUNDLE_KDF_MAX_ITERATIONS
    {
        return Err(AppError::InvalidInput("加密迭代参数超出安全范围".into()));
    }

    let salt = URL_SAFE
        .decode(envelope.salt.trim())
        .map_err(|_| AppError::InvalidInput("凭据盐值格式无效".into()))?;
    if salt.len() < 8 {
        return Err(AppError::InvalidInput("凭据盐值长度无效".into()));
    }

    let dk = pbkdf2_hmac_sha256_32(trimmed.as_bytes(), &salt, envelope.iterations);
    let key = URL_SAFE.encode(dk);
    let fernet = Fernet::new(&key)
        .ok_or_else(|| AppError::Storage("无法初始化备份解密引擎".into()))?;

    let plaintext = fernet
        .decrypt(envelope.ciphertext.trim())
        .map_err(|_| AppError::InvalidInput("备份口令错误或凭据密文已损坏，请核对口令后重试".into()))?;

    serde_json::from_slice(&plaintext)
        .map_err(|_| AppError::InvalidInput("解密后的凭据数据结构无效".into()))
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

    #[test]
    fn pbkdf2_hmac_sha256_matches_standard_test_vectors() {
        let to_hex = |bytes: [u8; 32]| {
            bytes
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        assert_eq!(
            to_hex(pbkdf2_hmac_sha256_32(b"password", b"salt", 1)),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            to_hex(pbkdf2_hmac_sha256_32(b"password", b"salt", 2)),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        assert_eq!(
            to_hex(pbkdf2_hmac_sha256_32(b"password", b"salt", 4096)),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    #[test]
    fn bundle_envelope_roundtrip_and_wrong_passphrase_rejection() {
        let secret_map = serde_json::json!({ "ssh": "super-secret-2026" });
        let counts = BundleSecretCounts {
            devices: 1,
            routes: 0,
            mqtt_brokers: 0,
            board_presets: 0,
        };
        let env = encrypt_bundle_envelope(&secret_map, counts.clone(), "sync-pass-123").unwrap();
        assert_eq!(env.version, BUNDLE_ENVELOPE_VERSION);
        assert_eq!(env.counts, counts);
        assert!(!env.ciphertext.contains("super-secret-2026"));

        let ok: serde_json::Value = decrypt_bundle_envelope(&env, "sync-pass-123").unwrap();
        assert_eq!(ok["ssh"], "super-secret-2026");

        let bad: AppResult<serde_json::Value> = decrypt_bundle_envelope(&env, "wrong-pass");
        assert!(bad.is_err());

        // Short passphrase rejected on encrypt
        assert!(encrypt_bundle_envelope(&secret_map, counts, "123").is_err());
    }
}
