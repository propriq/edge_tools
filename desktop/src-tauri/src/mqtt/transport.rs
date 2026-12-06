use crate::error::{AppError, AppResult};
use crate::storage::{
    normalize_mqtt_protocol, normalize_mqtt_transport, normalize_mqtt_ws_path, MqttBrokerRecord,
};
use rumqttc::{TlsConfiguration, Transport};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme};
use serde::{Deserialize, Serialize};
use std::io::BufReader;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_MQTT_PACKET_BYTES: usize = 10 * 1024 * 1024;
const TEST_CONNECT_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug)]
struct NoCertificateVerification {
    schemes: Vec<SignatureScheme>,
}

impl NoCertificateVerification {
    fn new() -> Self {
        let provider = rustls::crypto::ring::default_provider();
        Self {
            schemes: provider.signature_verification_algorithms.supported_schemes(),
        }
    }
}

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes.clone()
    }
}

fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn load_pem_certs(path_str: &str, label: &str) -> AppResult<Vec<CertificateDer<'static>>> {
    let path = expand_tilde(path_str);
    let data = std::fs::read(&path)
        .map_err(|e| AppError::InvalidInput(format!("无法读取{label} ({}): {e}", path.display())))?;
    let mut reader = BufReader::new(data.as_slice());
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::InvalidInput(format!("解析{label} PEM 失败: {e}")))?;
    if certs.is_empty() {
        return Err(AppError::InvalidInput(format!(
            "{label} 文件中未找到有效 PEM 证书"
        )));
    }
    Ok(certs)
}

fn load_pem_private_key(path_str: &str) -> AppResult<PrivateKeyDer<'static>> {
    let path = expand_tilde(path_str);
    let data = std::fs::read(&path)
        .map_err(|e| AppError::InvalidInput(format!("无法读取客户端私钥 ({}): {e}", path.display())))?;
    let mut reader = BufReader::new(data.as_slice());
    rustls_pemfile::private_key(&mut reader)
        .map_err(|e| AppError::InvalidInput(format!("解析客户端私钥 PEM 失败: {e}")))?
        .ok_or_else(|| AppError::InvalidInput("客户端私钥文件中未找到有效 PEM 私钥".into()))
}

pub fn build_rustls_client_config(
    tls_insecure: bool,
    ca_cert_path: &str,
    client_cert_path: &str,
    client_key_path: &str,
) -> AppResult<Arc<ClientConfig>> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| AppError::Internal(format!("初始化 TLS 协议版本失败: {e}")))?;

    let wants_cert_builder = if tls_insecure {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertificateVerification::new()))
    } else {
        let mut root_store = RootCertStore::empty();
        if !ca_cert_path.trim().is_empty() {
            let ca_certs = load_pem_certs(ca_cert_path, "CA 证书")?;
            let (added, _) = root_store.add_parsable_certificates(ca_certs);
            if added == 0 {
                return Err(AppError::InvalidInput("CA 证书文件中没有可解析的证书".into()));
            }
        } else {
            let native = rustls_native_certs::load_native_certs();
            root_store.add_parsable_certificates(native.certs);
        }
        builder.with_root_certificates(root_store)
    };

    let cert_p = client_cert_path.trim();
    let key_p = client_key_path.trim();
    let config = match (cert_p.is_empty(), key_p.is_empty()) {
        (true, true) => wants_cert_builder.with_no_client_auth(),
        (false, false) => {
            let certs = load_pem_certs(cert_p, "客户端证书")?;
            let key = load_pem_private_key(key_p)?;
            wants_cert_builder
                .with_client_auth_cert(certs, key)
                .map_err(|e| AppError::InvalidInput(format!("客户端证书与私钥不匹配: {e}")))?
        }
        _ => {
            return Err(AppError::InvalidInput(
                "双向 TLS (mTLS) 需要同时提供客户端证书与客户端私钥路径".into(),
            ));
        }
    };

    Ok(Arc::new(config))
}

fn format_ws_url(scheme: &str, host: &str, port: u16, ws_path: &str) -> String {
    let path = normalize_mqtt_ws_path(Some(ws_path));
    let host_part = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    format!("{scheme}://{host_part}:{port}{path}")
}

#[allow(clippy::too_many_arguments)]
fn resolve_transport_and_addr(
    transport_kind: &str,
    target_host: &str,
    target_port: u16,
    ws_path: &str,
    tls_insecure: bool,
    ca_cert_path: &str,
    client_cert_path: &str,
    client_key_path: &str,
) -> AppResult<(Transport, String, u16)> {
    match transport_kind {
        "tls" => {
            let cfg = build_rustls_client_config(
                tls_insecure,
                ca_cert_path,
                client_cert_path,
                client_key_path,
            )?;
            Ok((
                Transport::Tls(TlsConfiguration::Rustls(cfg)),
                target_host.to_string(),
                target_port,
            ))
        }
        "ws" => {
            let url = format_ws_url("ws", target_host, target_port, ws_path);
            Ok((Transport::Ws, url, target_port))
        }
        "wss" => {
            let cfg = build_rustls_client_config(
                tls_insecure,
                ca_cert_path,
                client_cert_path,
                client_key_path,
            )?;
            let url = format_ws_url("wss", target_host, target_port, ws_path);
            Ok((
                Transport::Wss(TlsConfiguration::Rustls(cfg)),
                url,
                target_port,
            ))
        }
        _ => Ok((Transport::Tcp, target_host.to_string(), target_port)),
    }
}

#[derive(Clone)]
pub enum MqttClientHandle {
    V3(rumqttc::AsyncClient),
    V5(rumqttc::v5::AsyncClient),
}

impl MqttClientHandle {
    pub async fn subscribe(&self, filter: &str, qos: u8) -> Result<(), String> {
        match self {
            Self::V3(c) => c
                .subscribe(filter, to_qos_v3(qos))
                .await
                .map_err(|e| e.to_string()),
            Self::V5(c) => c
                .subscribe(filter, to_qos_v5(qos))
                .await
                .map_err(|e| e.to_string()),
        }
    }

    pub async fn unsubscribe(&self, filter: &str) -> Result<(), String> {
        match self {
            Self::V3(c) => c.unsubscribe(filter).await.map_err(|e| e.to_string()),
            Self::V5(c) => c.unsubscribe(filter).await.map_err(|e| e.to_string()),
        }
    }

    pub async fn publish(
        &self,
        topic: &str,
        qos: u8,
        retain: bool,
        payload: &[u8],
    ) -> Result<(), String> {
        match self {
            Self::V3(c) => c
                .publish(topic, to_qos_v3(qos), retain, payload)
                .await
                .map_err(|e| e.to_string()),
            Self::V5(c) => c
                .publish(topic, to_qos_v5(qos), retain, payload.to_vec())
                .await
                .map_err(|e| e.to_string()),
        }
    }

    pub async fn disconnect(&self) -> Result<(), String> {
        match self {
            Self::V3(c) => c.disconnect().await.map_err(|e| e.to_string()),
            Self::V5(c) => c.disconnect().await.map_err(|e| e.to_string()),
        }
    }
}

pub enum MqttPollEvent {
    ConnAck,
    Publish {
        topic: String,
        payload: Vec<u8>,
        qos: u8,
        retain: bool,
    },
    Other,
}

pub struct MqttPollError {
    pub message: String,
    pub fatal: bool,
}

pub enum MqttDriver {
    V3(Box<rumqttc::EventLoop>),
    V5(Box<rumqttc::v5::EventLoop>),
}

impl MqttDriver {
    pub async fn poll(&mut self) -> Result<MqttPollEvent, MqttPollError> {
        match self {
            Self::V3(ev) => match ev.poll().await {
                Ok(rumqttc::Event::Incoming(rumqttc::Incoming::ConnAck(_))) => {
                    Ok(MqttPollEvent::ConnAck)
                }
                Ok(rumqttc::Event::Incoming(rumqttc::Incoming::Publish(p))) => {
                    Ok(MqttPollEvent::Publish {
                        topic: p.topic,
                        payload: p.payload.to_vec(),
                        qos: from_qos_v3(p.qos),
                        retain: p.retain,
                    })
                }
                Ok(_) => Ok(MqttPollEvent::Other),
                Err(err) => Err(classify_mqtt_error(&err.to_string())),
            },
            Self::V5(ev) => match ev.poll().await {
                Ok(rumqttc::v5::Event::Incoming(rumqttc::v5::Incoming::ConnAck(_))) => {
                    Ok(MqttPollEvent::ConnAck)
                }
                Ok(rumqttc::v5::Event::Incoming(rumqttc::v5::Incoming::Publish(p))) => {
                    Ok(MqttPollEvent::Publish {
                        topic: String::from_utf8_lossy(&p.topic).into_owned(),
                        payload: p.payload.to_vec(),
                        qos: from_qos_v5(p.qos),
                        retain: p.retain,
                    })
                }
                Ok(_) => Ok(MqttPollEvent::Other),
                Err(err) => Err(classify_mqtt_error(&err.to_string())),
            },
        }
    }
}

pub fn create_client_and_driver(
    broker: &MqttBrokerRecord,
    password: Option<String>,
    client_id: &str,
    target_host: &str,
    target_port: u16,
) -> AppResult<(MqttClientHandle, MqttDriver)> {
    let transport_kind = normalize_mqtt_transport(Some(&broker.transport), broker.use_tls);
    let (transport, addr, port) = resolve_transport_and_addr(
        &transport_kind,
        target_host,
        target_port,
        &broker.ws_path,
        broker.tls_insecure,
        &broker.ca_cert_path,
        &broker.client_cert_path,
        &broker.client_key_path,
    )?;

    let protocol = normalize_mqtt_protocol(Some(&broker.protocol_version));
    let keep_alive = Duration::from_secs(u64::from(broker.keep_alive_secs.max(5)));

    if protocol == "5.0" {
        let mut opts = rumqttc::v5::MqttOptions::new(client_id, addr, port);
        opts.set_keep_alive(keep_alive);
        opts.set_clean_start(broker.clean_session);
        opts.set_max_packet_size(Some(MAX_MQTT_PACKET_BYTES as u32));
        if !broker.username.trim().is_empty() {
            opts.set_credentials(broker.username.trim(), password.unwrap_or_default());
        }
        opts.set_transport(transport);
        let (client, eventloop) = rumqttc::v5::AsyncClient::new(opts, 512);
        Ok((MqttClientHandle::V5(client), MqttDriver::V5(Box::new(eventloop))))
    } else {
        let mut opts = rumqttc::MqttOptions::new(client_id, addr, port);
        opts.set_keep_alive(keep_alive);
        opts.set_clean_session(broker.clean_session);
        opts.set_max_packet_size(MAX_MQTT_PACKET_BYTES, MAX_MQTT_PACKET_BYTES);
        if !broker.username.trim().is_empty() {
            opts.set_credentials(broker.username.trim(), password.unwrap_or_default());
        }
        opts.set_transport(transport);
        let (client, eventloop) = rumqttc::AsyncClient::new(opts, 512);
        Ok((MqttClientHandle::V3(client), MqttDriver::V3(Box::new(eventloop))))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttBrokerTestInput {
    pub broker_id: Option<String>,
    pub device_id: Option<String>,
    pub host: String,
    pub port: u16,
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttBrokerTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub protocol_version: String,
    pub transport: String,
    pub resolved_client_id: String,
    pub message: String,
}

pub async fn run_connection_test(
    broker: &MqttBrokerRecord,
    password: Option<String>,
    client_id: String,
    target_host: &str,
    target_port: u16,
) -> MqttBrokerTestResult {
    let started = Instant::now();
    let protocol_version = normalize_mqtt_protocol(Some(&broker.protocol_version));
    let transport = normalize_mqtt_transport(Some(&broker.transport), broker.use_tls);

    let (client, mut driver) = match create_client_and_driver(
        broker,
        password,
        &client_id,
        target_host,
        target_port,
    ) {
        Ok(pair) => pair,
        Err(err) => {
            return MqttBrokerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                protocol_version,
                transport,
                resolved_client_id: client_id,
                message: err.to_string(),
            };
        }
    };

    let probe = tokio::time::timeout(TEST_CONNECT_TIMEOUT, async {
        loop {
            match driver.poll().await {
                Ok(MqttPollEvent::ConnAck) => return Ok(()),
                Ok(_) => continue,
                Err(err) => return Err(err.message),
            }
        }
    })
    .await;

    let _ = client.disconnect().await;
    let latency_ms = started.elapsed().as_millis() as u64;

    match probe {
        Ok(Ok(())) => MqttBrokerTestResult {
            ok: true,
            latency_ms,
            protocol_version: protocol_version.clone(),
            transport: transport.clone(),
            resolved_client_id: client_id,
            message: format!(
                "握手成功 · {} ms · MQTT {} ({})",
                latency_ms,
                protocol_version,
                transport.to_uppercase()
            ),
        },
        Ok(Err(msg)) => MqttBrokerTestResult {
            ok: false,
            latency_ms,
            protocol_version,
            transport,
            resolved_client_id: client_id,
            message: msg,
        },
        Err(_) => MqttBrokerTestResult {
            ok: false,
            latency_ms,
            protocol_version,
            transport,
            resolved_client_id: client_id,
            message: format!(
                "连接超时（{}s 内未收到 Broker 响应），请检查地址、端口、协议或防火墙",
                TEST_CONNECT_TIMEOUT.as_secs()
            ),
        },
    }
}

pub fn classify_mqtt_error(raw: &str) -> MqttPollError {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("badusernameorpassword")
        || lower.contains("notauthorized")
        || lower.contains("bad user name")
        || lower.contains("not authorized")
    {
        MqttPollError {
            message: format!("认证失败，请检查账号和密码 ({raw})"),
            fatal: true,
        }
    } else if lower.contains("identifierrejected")
        || lower.contains("clientidentifiernotvalid")
        || lower.contains("badclientid")
    {
        MqttPollError {
            message: format!("Client ID 被 Broker 拒绝，请检查格式或改用随机 ID ({raw})"),
            fatal: true,
        }
    } else if lower.contains("unacceptableprotocolversion")
        || lower.contains("unsupportedprotocolversion")
    {
        MqttPollError {
            message: format!("Broker 不支持当前 MQTT 协议版本，可尝试切换 3.1.1 / 5.0 ({raw})"),
            fatal: true,
        }
    } else if lower.contains("invalidcertificate")
        || lower.contains("unknownissuer")
        || lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("handshake")
    {
        MqttPollError {
            message: format!(
                "TLS 握手失败，若为自签名证书请在高级选项开启「允许自签名证书」({raw})"
            ),
            fatal: false,
        }
    } else if lower.contains("connection closed by peer")
        || lower.contains("unexpectedeof")
        || lower.contains("unexpected eof")
        || lower.contains("connection reset")
    {
        MqttPollError {
            message: format!(
                "Broker 主动断开了连接（常见原因：Client ID 冲突互踢、端口协议不匹配或鉴权/订阅被拒）({raw})"
            ),
            fatal: false,
        }
    } else if lower.contains("connection refused") {
        MqttPollError {
            message: format!("Broker 拒绝连接，请检查地址、端口或防火墙 ({raw})"),
            fatal: false,
        }
    } else if lower.contains("timed out") || lower.contains("timeout") {
        MqttPollError {
            message: format!("连接超时，正在重试 ({raw})"),
            fatal: false,
        }
    } else {
        MqttPollError {
            message: raw.to_string(),
            fatal: false,
        }
    }
}

fn to_qos_v3(qos: u8) -> rumqttc::QoS {
    match qos {
        1 => rumqttc::QoS::AtLeastOnce,
        2 => rumqttc::QoS::ExactlyOnce,
        _ => rumqttc::QoS::AtMostOnce,
    }
}

fn from_qos_v3(qos: rumqttc::QoS) -> u8 {
    match qos {
        rumqttc::QoS::AtMostOnce => 0,
        rumqttc::QoS::AtLeastOnce => 1,
        rumqttc::QoS::ExactlyOnce => 2,
    }
}

fn to_qos_v5(qos: u8) -> rumqttc::v5::mqttbytes::QoS {
    match qos {
        1 => rumqttc::v5::mqttbytes::QoS::AtLeastOnce,
        2 => rumqttc::v5::mqttbytes::QoS::ExactlyOnce,
        _ => rumqttc::v5::mqttbytes::QoS::AtMostOnce,
    }
}

fn from_qos_v5(qos: rumqttc::v5::mqttbytes::QoS) -> u8 {
    match qos {
        rumqttc::v5::mqttbytes::QoS::AtMostOnce => 0,
        rumqttc::v5::mqttbytes::QoS::AtLeastOnce => 1,
        rumqttc::v5::mqttbytes::QoS::ExactlyOnce => 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_rustls_config_for_default_and_insecure_modes() {
        let normal = build_rustls_client_config(false, "", "", "");
        assert!(normal.is_ok());

        let insecure = build_rustls_client_config(true, "", "", "");
        assert!(insecure.is_ok());

        let half_mtls = build_rustls_client_config(false, "", "/tmp/nonexistent.crt", "");
        assert!(half_mtls.is_err());
    }

    #[test]
    fn formats_ws_urls_with_ipv4_and_ipv6() {
        assert_eq!(
            format_ws_url("ws", "10.0.0.108", 8083, "mqtt"),
            "ws://10.0.0.108:8083/mqtt"
        );
        assert_eq!(
            format_ws_url("wss", "::1", 8084, "/ws/mqtt"),
            "wss://[::1]:8084/ws/mqtt"
        );
    }

    #[test]
    fn classifies_fatal_and_retryable_errors() {
        assert!(classify_mqtt_error("BadUserNameOrPassword").fatal);
        assert!(classify_mqtt_error("UnsupportedProtocolVersion").fatal);
        assert!(classify_mqtt_error("IdentifierRejected").fatal);
        assert!(!classify_mqtt_error("Connection refused").fatal);
        assert!(classify_mqtt_error("UnknownIssuer certificate").message.contains("自签名"));
    }
}
