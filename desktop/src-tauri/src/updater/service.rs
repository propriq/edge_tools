use super::manifest::*;
use crate::error::{AppError, AppResult};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
use url::Url;

const METADATA_TIMEOUT: Duration = Duration::from_secs(12);
const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub source_used: String,
    pub install_mode: InstallMode,
    pub package_format: String,
    pub target: String,
    pub release_notes: String,
    pub release_url: String,
    pub published_at: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub signed: bool,
    pub pubkey_configured: bool,
    pub checked_at: String,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    /// "checking" | "downloading" | "verifying" | "installing" | "readyToRestart" | "downloaded" | "cancelled" | "error"
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub message: String,
    pub file_path: Option<String>,
    pub sha256_verified: bool,
}

pub trait UpdateEventSink: Send + Sync + 'static {
    fn emit_update_progress(&self, ev: UpdateProgressEvent);
}

#[derive(Default)]
pub struct NoopUpdateSink;

impl UpdateEventSink for NoopUpdateSink {
    fn emit_update_progress(&self, _ev: UpdateProgressEvent) {}
}

#[derive(Default)]
struct CachedPlan {
    check: Option<UpdateCheckResult>,
    manifest_url: Option<String>,
    installer_asset: Option<ReleaseAsset>,
    sha256sums_url: Option<String>,
    downloaded_path: Option<PathBuf>,
    ready_to_restart: bool,
    active_cancel: Option<CancellationToken>,
}

#[derive(Clone)]
pub struct UpdateService {
    user_agent: String,
    sink: Arc<dyn UpdateEventSink>,
    state: Arc<Mutex<CachedPlan>>,
    pubkey: String,
}

impl UpdateService {
    pub fn new(sink: Arc<dyn UpdateEventSink>, configured_pubkey: String) -> Self {
        let compiled_pubkey = option_env!("EDGE_TOOLS_UPDATER_PUBKEY")
            .unwrap_or("")
            .trim()
            .to_string();
        let pubkey = if !compiled_pubkey.is_empty() {
            compiled_pubkey
        } else {
            configured_pubkey.trim().to_string()
        };

        let user_agent = format!(
            "EdgeTools/{} ({}; {})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        );

        Self {
            user_agent,
            sink,
            state: Arc::new(Mutex::new(CachedPlan::default())),
            pubkey,
        }
    }

    /// Build a fresh HTTP client so OS proxy changes (e.g. toggling VPN/system proxy after startup)
    /// take effect immediately instead of staying pinned to the startup snapshot.
    fn build_http_client(&self) -> reqwest::Client {
        reqwest::Client::builder()
            .user_agent(&self.user_agent)
            .connect_timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }

    pub fn is_pubkey_configured(&self) -> bool {
        !self.pubkey.trim().is_empty()
    }

    pub fn cancel_download(&self) {
        if let Some(cancel) = self.state.lock().unwrap().active_cancel.take() {
            cancel.cancel();
        }
    }

    pub async fn check_update(
        &self,
        source: &str,
        custom_url: &str,
    ) -> AppResult<UpdateCheckResult> {
        let client = self.build_http_client();
        match self.check_update_inner(&client, source, custom_url).await {
            Ok(result) => {
                tracing::info!(
                    current = %result.current_version,
                    latest = %result.latest_version,
                    has_update = result.has_update,
                    source_requested = %source,
                    source_used = %result.source_used,
                    install_mode = ?result.install_mode,
                    "update check completed"
                );
                Ok(result)
            }
            Err(err) => {
                tracing::warn!(
                    source_requested = %source,
                    error = %err,
                    "update check failed"
                );
                Err(err)
            }
        }
    }

    async fn check_update_inner(
        &self,
        client: &reqwest::Client,
        source: &str,
        custom_url: &str,
    ) -> AppResult<UpdateCheckResult> {
        let current_version = env!("CARGO_PKG_VERSION").to_string();
        let os = std::env::consts::OS;
        let arch = std::env::consts::ARCH;
        let pkg_format = detect_package_format();
        let target = current_updater_target();
        let mut warning: Option<String> = None;

        let (parsed, preverified_signed) = match source {
            "custom" => {
                let trimmed = custom_url.trim();
                let url = Url::parse(trimmed)
                    .map_err(|_| AppError::InvalidInput("请输入有效的自定义更新源 URL".into()))?;
                if url.scheme() != "http" && url.scheme() != "https" {
                    return Err(AppError::InvalidInput(
                        "自定义更新源仅支持 http:// 或 https://".into(),
                    ));
                }
                let body = self.fetch_text(client, url.as_str()).await?;
                parse_tauri_manifest(&body, url.as_str(), "custom", &target)
                    .map_err(AppError::Io)?
            }
            "gitee" => {
                let body = self.fetch_text(client, GITEE_LATEST_API_URL).await.map_err(|e| {
                    let msg = e.to_string();
                    if msg.contains("HTTP 404") || msg.contains("HTTP 403") {
                        AppError::Connection(
                            "Gitee 仓库未公开或暂无 Release，请先将 Gitee 仓库设为开源，或切换为 GitHub 源".into(),
                        )
                    } else {
                        e
                    }
                })?;
                let rel = parse_gitee_release(&body, os, arch, pkg_format).map_err(AppError::Io)?;
                (rel, false)
            }
            "github" => {
                self.fetch_github_release(client, os, arch, pkg_format, &target)
                    .await?
            }
            _ => {
                // "auto": try GitHub Release first (public canonical source), and transparently
                // fall back to Gitee mirror if GitHub is unreachable or times out.
                match self
                    .fetch_github_release(client, os, arch, pkg_format, &target)
                    .await
                {
                    Ok(pair) => pair,
                    Err(gh_err) => {
                        tracing::info!(error = %gh_err, "GitHub update check unreachable, falling back to Gitee mirror");
                        match self.fetch_text(client, GITEE_LATEST_API_URL).await {
                            Ok(body) => {
                                let rel = parse_gitee_release(&body, os, arch, pkg_format)
                                    .map_err(AppError::Io)?;
                                (rel, false)
                            }
                            Err(_) => return Err(gh_err),
                        }
                    }
                }
            }
        };

        let has_update = is_newer_version(&current_version, &parsed.version);

        // Verify whether the attached `latest.json` / `latest-gitee.json` actually carries a
        // signed entry for this OS/arch target before advertising `inApp` auto-update.
        let mut has_signed_for_target = preverified_signed;
        if has_update && !has_signed_for_target && pkg_format != "linux-deb" {
            if let Some(m_url) = parsed.manifest_url.as_deref() {
                if let Ok(m_text) = self.fetch_text(client, m_url).await {
                    if let Ok((_, signed)) =
                        parse_tauri_manifest(&m_text, m_url, &parsed.source_used, &target)
                    {
                        has_signed_for_target = signed;
                    }
                }
            }
        }

        let pubkey_configured = self.is_pubkey_configured();
        let install_mode = resolve_install_mode(
            pkg_format,
            has_signed_for_target,
            pubkey_configured,
            parsed.installer_asset.is_some(),
        );

        if has_update && pkg_format != "linux-deb" && has_signed_for_target && !pubkey_configured {
            warning = Some(
                "当前安装包未内置更新验签公钥，将回退为下载安装包方式更新".into(),
            );
        }

        let result = UpdateCheckResult {
            current_version,
            latest_version: parsed.version,
            has_update,
            source_used: parsed.source_used,
            install_mode,
            package_format: pkg_format.to_string(),
            target,
            release_notes: parsed.notes,
            release_url: parsed.release_url,
            published_at: parsed.published_at,
            asset_name: parsed.installer_asset.as_ref().map(|a| a.name.clone()),
            asset_size: parsed.installer_asset.as_ref().and_then(|a| a.size),
            signed: has_signed_for_target && pubkey_configured,
            pubkey_configured,
            checked_at: chrono::Utc::now().to_rfc3339(),
            warning,
        };

        {
            let mut guard = self.state.lock().unwrap();
            guard.check = Some(result.clone());
            guard.manifest_url = parsed.manifest_url;
            guard.installer_asset = parsed.installer_asset;
            guard.sha256sums_url = parsed.sha256sums_url;
            if !has_update {
                guard.ready_to_restart = false;
            }
        }

        Ok(result)
    }

    pub async fn download_and_install(&self, app: &AppHandle) -> AppResult<UpdateProgressEvent> {
        let (check, manifest_url, installer_asset, sha256sums_url, cancel) = {
            let mut guard = self.state.lock().unwrap();
            if guard.active_cancel.is_some() {
                return Err(AppError::InvalidInput("更新任务正在进行中".into()));
            }
            let check = guard
                .check
                .clone()
                .ok_or_else(|| AppError::InvalidInput("请先检查更新".into()))?;
            if !check.has_update {
                return Err(AppError::InvalidInput("当前已是最新版本".into()));
            }
            let cancel = CancellationToken::new();
            guard.active_cancel = Some(cancel.clone());
            (
                check,
                guard.manifest_url.clone(),
                guard.installer_asset.clone(),
                guard.sha256sums_url.clone(),
                cancel,
            )
        };

        let outcome = match check.install_mode {
            InstallMode::InApp => {
                let m_url = manifest_url.ok_or_else(|| {
                    AppError::NotFound("未找到签名更新清单 (latest.json)".into())
                })?;
                self.run_in_app_update(app, &m_url, cancel.clone()).await
            }
            InstallMode::DebInstaller | InstallMode::Installer => {
                let asset = installer_asset
                    .ok_or_else(|| AppError::NotFound("当前平台暂无可下载安装包".into()))?;
                self.run_installer_download(
                    app,
                    &asset,
                    sha256sums_url.as_deref(),
                    cancel.clone(),
                )
                .await
            }
            InstallMode::Manual => Err(AppError::NotFound(
                "当前平台暂无直链安装包，请前往 Release 页面手动下载".into(),
            )),
        };

        {
            let mut guard = self.state.lock().unwrap();
            guard.active_cancel = None;
            if let Ok(ref ev) = outcome {
                if ev.phase == "readyToRestart" {
                    guard.ready_to_restart = true;
                } else if ev.phase == "downloaded" {
                    guard.downloaded_path = ev.file_path.as_ref().map(PathBuf::from);
                }
            }
        }

        if let Err(ref err) = outcome {
            let phase = if cancel.is_cancelled() {
                "cancelled"
            } else {
                "error"
            };
            self.emit(UpdateProgressEvent {
                phase: phase.into(),
                downloaded_bytes: 0,
                total_bytes: None,
                percent: None,
                message: err.to_string(),
                file_path: None,
                sha256_verified: false,
            });
        }

        outcome
    }

    pub fn open_downloaded(&self, app: &AppHandle, reveal_folder: bool) -> AppResult<()> {
        let path = self
            .state
            .lock()
            .unwrap()
            .downloaded_path
            .clone()
            .ok_or_else(|| AppError::NotFound("尚未下载安装包".into()))?;
        let target = if reveal_folder {
            path.parent().unwrap_or(path.as_path()).to_path_buf()
        } else {
            path
        };
        app.opener()
            .open_path(target.to_string_lossy().into_owned(), None::<String>)
            .map_err(|e| AppError::Io(format!("打开更新文件失败: {e}")))
    }

    async fn fetch_github_release(
        &self,
        client: &reqwest::Client,
        os: &str,
        arch: &str,
        pkg_format: &str,
        target: &str,
    ) -> AppResult<(ParsedRelease, bool)> {
        // 1. Rate-limit-free primary: static `releases/latest/download/latest.json` redirect.
        //    Works reliably behind shared VPN/proxy/office NAT IPs where `api.github.com` hits 403.
        let mut discovered_tag: Option<String> = None;
        if let Ok(Ok(resp)) = tokio::time::timeout(
            METADATA_TIMEOUT,
            client.get(GITHUB_LATEST_JSON_URL).send(),
        )
        .await
        {
            discovered_tag = extract_github_tag_from_redirect_url(resp.url().as_str());
            if resp.status().is_success() {
                if let Ok(Ok(body)) = tokio::time::timeout(METADATA_TIMEOUT, resp.text()).await {
                    if let Ok((mut parsed, signed)) =
                        parse_tauri_manifest(&body, GITHUB_LATEST_JSON_URL, "github", target)
                    {
                        // Linux `.deb` is not inside `latest.json` (which targets AppImage); enrich
                        // from rate-limit-free `expanded_assets` so `.deb` + SHA256SUMS are available.
                        if pkg_format == "linux-deb" {
                            let tag_for_assets = discovered_tag
                                .as_deref()
                                .unwrap_or(parsed.tag_name.as_str());
                            if let Ok(html) = self
                                .fetch_text(
                                    client,
                                    &format!("{GITHUB_EXPANDED_ASSETS_PREFIX}{tag_for_assets}"),
                                )
                                .await
                            {
                                let expanded = parse_github_expanded_assets(
                                    &html,
                                    tag_for_assets,
                                    os,
                                    arch,
                                    pkg_format,
                                );
                                if expanded.installer_asset.is_some() {
                                    parsed.installer_asset = expanded.installer_asset;
                                }
                                if expanded.sha256sums_url.is_some() {
                                    parsed.sha256sums_url = expanded.sha256sums_url;
                                }
                            }
                        }
                        return Ok((parsed, signed));
                    }
                }
            }
        }

        // 2. Fallback to GitHub REST API (gives full release notes & asset sizes when within 60 req/hr quota).
        match self.fetch_text(client, GITHUB_LATEST_API_URL).await {
            Ok(body) => {
                let rel = parse_github_release(&body, os, arch, pkg_format).map_err(AppError::Io)?;
                return Ok((rel, false));
            }
            Err(api_err) => {
                tracing::info!(error = %api_err, "GitHub REST API unavailable/rate-limited; using web redirect fallback");
            }
        }

        // 3. Final rate-limit-free fallback (for older releases lacking `latest.json` while `api.github.com`
        //    is rate-limited on shared proxy IPs): follow `/releases/latest` -> tag -> `expanded_assets/<tag>`.
        let tag = match discovered_tag {
            Some(t) => t,
            None => {
                let resp = tokio::time::timeout(
                    METADATA_TIMEOUT,
                    client.get(GITHUB_LATEST_TAG_URL).send(),
                )
                .await
                .map_err(|_| AppError::Timeout("请求 GitHub 最新版本超时".into()))?
                .map_err(|e| AppError::Connection(format!("连接 GitHub 失败: {e}")))?;
                extract_github_tag_from_redirect_url(resp.url().as_str()).ok_or_else(|| {
                    AppError::Connection("GitHub 暂无法获取最新 Release（API 可能已达速率上限）".into())
                })?
            }
        };

        let expanded_url = format!("{GITHUB_EXPANDED_ASSETS_PREFIX}{tag}");
        let html = self.fetch_text(client, &expanded_url).await.unwrap_or_default();
        let rel = parse_github_expanded_assets(&html, &tag, os, arch, pkg_format);
        Ok((rel, false))
    }

    async fn fetch_text(&self, client: &reqwest::Client, url: &str) -> AppResult<String> {
        let resp = tokio::time::timeout(METADATA_TIMEOUT, client.get(url).send())
            .await
            .map_err(|_| AppError::Timeout(format!("请求更新源超时: {url}")))?
            .map_err(|e| AppError::Connection(format!("连接更新源失败: {e}")))?;
        if !resp.status().is_success() {
            return Err(AppError::Connection(format!(
                "更新源返回 HTTP {}",
                resp.status().as_u16()
            )));
        }
        tokio::time::timeout(METADATA_TIMEOUT, resp.text())
            .await
            .map_err(|_| AppError::Timeout("读取更新清单超时".into()))?
            .map_err(|e| AppError::Io(format!("读取更新响应失败: {e}")))
    }

    async fn run_in_app_update(
        &self,
        app: &AppHandle,
        manifest_url: &str,
        cancel: CancellationToken,
    ) -> AppResult<UpdateProgressEvent> {
        let endpoint = Url::parse(manifest_url)
            .map_err(|e| AppError::InvalidInput(format!("更新清单 URL 无效: {e}")))?;
        let pubkey = self.pubkey.trim().to_string();
        if pubkey.is_empty() {
            return Err(AppError::InvalidInput("未配置更新签名公钥".into()));
        }

        self.emit(UpdateProgressEvent {
            phase: "downloading".into(),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0.0),
            message: "正在获取签名更新包…".into(),
            file_path: None,
            sha256_verified: false,
        });

        let updater = app
            .updater_builder()
            .pubkey(pubkey)
            .endpoints(vec![endpoint])
            .map_err(|e| AppError::Io(format!("初始化更新器失败: {e}")))?
            .timeout(Duration::from_secs(300))
            .build()
            .map_err(|e| AppError::Io(format!("构建更新器失败: {e}")))?;

        let update = updater
            .check()
            .await
            .map_err(|e| AppError::Connection(format!("拉取签名清单失败: {e}")))?
            .ok_or_else(|| AppError::NotFound("当前已是最新版本".into()))?;

        let sink = Arc::clone(&self.sink);
        let downloaded = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let downloaded_cb = Arc::clone(&downloaded);
        let last_emit = Arc::new(Mutex::new(Instant::now() - PROGRESS_THROTTLE));
        let last_emit_cb = Arc::clone(&last_emit);

        let sink_finish = Arc::clone(&self.sink);
        let downloaded_finish = Arc::clone(&downloaded);

        let download_fut = update.download_and_install(
            move |chunk_len, content_len| {
                let acc = downloaded_cb
                    .fetch_add(chunk_len as u64, std::sync::atomic::Ordering::Relaxed)
                    + chunk_len as u64;
                let mut ts = last_emit_cb.lock().unwrap();
                if ts.elapsed() >= PROGRESS_THROTTLE {
                    *ts = Instant::now();
                    let pct = content_len
                        .filter(|&t| t > 0)
                        .map(|t| ((acc as f64 / t as f64) * 100.0).min(99.5));
                    sink.emit_update_progress(UpdateProgressEvent {
                        phase: "downloading".into(),
                        downloaded_bytes: acc,
                        total_bytes: content_len,
                        percent: pct,
                        message: "正在下载并校验更新包…".into(),
                        file_path: None,
                        sha256_verified: false,
                    });
                }
            },
            move || {
                let acc = downloaded_finish.load(std::sync::atomic::Ordering::Relaxed);
                sink_finish.emit_update_progress(UpdateProgressEvent {
                    phase: "installing".into(),
                    downloaded_bytes: acc,
                    total_bytes: Some(acc),
                    percent: Some(100.0),
                    message: "签名校验通过，正在安装更新…".into(),
                    file_path: None,
                    sha256_verified: true,
                });
            },
        );

        tokio::select! {
            _ = cancel.cancelled() => {
                return Err(AppError::Cancelled("已取消更新".into()));
            }
            res = download_fut => {
                res.map_err(|e| AppError::Io(format!("下载或验签安装失败: {e}")))?;
            }
        }

        let total = downloaded.load(std::sync::atomic::Ordering::Relaxed);
        let done = UpdateProgressEvent {
            phase: "readyToRestart".into(),
            downloaded_bytes: total,
            total_bytes: Some(total),
            percent: Some(100.0),
            message: "更新已就绪，重启应用即可生效".into(),
            file_path: None,
            sha256_verified: true,
        };
        self.emit(done.clone());
        Ok(done)
    }

    async fn run_installer_download(
        &self,
        app: &AppHandle,
        asset: &ReleaseAsset,
        sha256sums_url: Option<&str>,
        cancel: CancellationToken,
    ) -> AppResult<UpdateProgressEvent> {
        let safe_name = sanitize_asset_filename(&asset.name)?;
        let target_dir = resolve_download_dir(app);
        std::fs::create_dir_all(&target_dir)
            .map_err(|e| AppError::Io(format!("创建更新下载目录失败: {e}")))?;
        let final_path = target_dir.join(&safe_name);
        let part_path = target_dir.join(format!("{safe_name}.part"));

        self.emit(UpdateProgressEvent {
            phase: "downloading".into(),
            downloaded_bytes: 0,
            total_bytes: asset.size,
            percent: Some(0.0),
            message: format!("正在下载 {safe_name}…"),
            file_path: None,
            sha256_verified: false,
        });

        let client = self.build_http_client();
        let expected_sha256 = if let Some(sum_url) = sha256sums_url {
            self.fetch_text(&client, sum_url)
                .await
                .ok()
                .and_then(|txt| parse_sha256sums(&txt, &asset.name))
        } else {
            None
        };

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::Cancelled("已取消更新".into())),
            r = client.get(&asset.download_url).send() => {
                r.map_err(|e| AppError::Connection(format!("下载安装包失败: {e}")))?
            }
        };
        if !resp.status().is_success() {
            return Err(AppError::Connection(format!(
                "安装包下载失败: HTTP {}",
                resp.status().as_u16()
            )));
        }

        let total_bytes = resp.content_length().or(asset.size);
        let mut file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| AppError::Io(format!("创建本地安装包文件失败: {e}")))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now() - PROGRESS_THROTTLE;
        let mut stream = resp.bytes_stream();

        while let Some(chunk_res) = tokio::select! {
            _ = cancel.cancelled() => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(AppError::Cancelled("已取消更新".into()));
            }
            next = stream.next() => next,
        } {
            let chunk = chunk_res.map_err(|e| {
                let _ = std::fs::remove_file(&part_path);
                AppError::Connection(format!("下载中断: {e}"))
            })?;
            file.write_all(&chunk).await.map_err(|e| {
                let _ = std::fs::remove_file(&part_path);
                AppError::Io(format!("写入安装包失败: {e}"))
            })?;
            hasher.update(&chunk);
            downloaded += chunk.len() as u64;

            if last_emit.elapsed() >= PROGRESS_THROTTLE {
                last_emit = Instant::now();
                let pct = total_bytes
                    .filter(|&t| t > 0)
                    .map(|t| ((downloaded as f64 / t as f64) * 100.0).min(99.5));
                self.emit(UpdateProgressEvent {
                    phase: "downloading".into(),
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: pct,
                    message: format!("正在下载 {safe_name}…"),
                    file_path: None,
                    sha256_verified: false,
                });
            }
        }

        file.flush()
            .await
            .map_err(|e| AppError::Io(format!("刷新下载文件失败: {e}")))?;
        drop(file);

        let mut sha256_verified = false;
        if let Some(expected) = expected_sha256 {
            self.emit(UpdateProgressEvent {
                phase: "verifying".into(),
                downloaded_bytes: downloaded,
                total_bytes: total_bytes.or(Some(downloaded)),
                percent: Some(100.0),
                message: "正在校验 SHA-256 完整性…".into(),
                file_path: None,
                sha256_verified: false,
            });
            let actual = format!("{:x}", hasher.finalize());
            if actual != expected {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(AppError::Io(format!(
                    "安装包 SHA-256 校验不匹配（可能下载损坏），已自动清理"
                )));
            }
            sha256_verified = true;
        }

        if final_path.exists() {
            let _ = tokio::fs::remove_file(&final_path).await;
        }
        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|e| AppError::Io(format!("保存安装包失败: {e}")))?;

        #[cfg(unix)]
        if safe_name.to_ascii_lowercase().ends_with(".appimage") {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&final_path, std::fs::Permissions::from_mode(0o755));
        }

        let path_str = final_path.to_string_lossy().into_owned();
        let done = UpdateProgressEvent {
            phase: "downloaded".into(),
            downloaded_bytes: downloaded,
            total_bytes: Some(downloaded),
            percent: Some(100.0),
            message: if sha256_verified {
                "安装包下载完成（SHA-256 校验通过）".into()
            } else {
                "安装包下载完成".into()
            },
            file_path: Some(path_str),
            sha256_verified,
        };
        self.emit(done.clone());
        Ok(done)
    }

    fn emit(&self, ev: UpdateProgressEvent) {
        self.sink.emit_update_progress(ev);
    }
}

fn sanitize_asset_filename(raw: &str) -> AppResult<String> {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .ok_or_else(|| AppError::InvalidInput("无效的安装包文件名".into()))?;
    if base.contains('/') || base.contains('\\') {
        return Err(AppError::InvalidInput("无效的安装包文件名".into()));
    }
    Ok(base.to_string())
}

fn resolve_download_dir(app: &AppHandle) -> PathBuf {
    if let Ok(dl) = app.path().download_dir() {
        return dl;
    }
    if let Some(dl) = dirs::download_dir() {
        return dl;
    }
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("updates")
}
