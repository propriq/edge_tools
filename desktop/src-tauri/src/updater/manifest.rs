use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const GITHUB_RELEASES_PAGE: &str = "https://github.com/propriq/edge_tools/releases";
pub const GITEE_RELEASES_PAGE: &str = "https://gitee.com/propriq/edge_tools/releases";
pub const GITHUB_LATEST_JSON_URL: &str =
    "https://github.com/propriq/edge_tools/releases/latest/download/latest.json";
pub const GITHUB_LATEST_API_URL: &str =
    "https://api.github.com/repos/propriq/edge_tools/releases/latest";
pub const GITHUB_LATEST_TAG_URL: &str =
    "https://github.com/propriq/edge_tools/releases/latest";
pub const GITHUB_EXPANDED_ASSETS_PREFIX: &str =
    "https://github.com/propriq/edge_tools/releases/expanded_assets/";
pub const GITEE_LATEST_API_URL: &str =
    "https://gitee.com/api/v5/repos/propriq/edge_tools/releases/latest";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallMode {
    /// Verified minisign in-app atomic update via `tauri-plugin-updater` + restart.
    InApp,
    /// Linux `.deb` package installation: download `.deb` + SHA-256 verify + install command/open.
    DebInstaller,
    /// Download platform installer (`.dmg` / `.exe` / `.AppImage`) + SHA-256 verify + open.
    Installer,
    /// Fallback when no matching asset URL exists — open Release web page.
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub name: String,
    pub download_url: String,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TauriPlatformEntry {
    pub url: String,
    pub signature: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TauriLatestManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub platforms: HashMap<String, TauriPlatformEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubAssetRaw {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseRaw {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAssetRaw>,
}

#[derive(Debug, Clone, Deserialize)]
struct GiteeAssetRaw {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GiteeReleaseRaw {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    assets: Vec<GiteeAssetRaw>,
}

#[derive(Debug, Clone)]
pub struct ParsedRelease {
    pub version: String,
    pub tag_name: String,
    pub notes: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub source_used: String,
    pub manifest_url: Option<String>,
    pub sha256sums_url: Option<String>,
    pub installer_asset: Option<ReleaseAsset>,
}

/// Detects the current installation packaging format for truthful UI display & update strategy.
pub fn detect_package_format() -> &'static str {
    detect_package_format_for(
        std::env::consts::OS,
        std::env::var_os("APPIMAGE").is_some(),
    )
}

pub fn detect_package_format_for(os: &str, has_appimage_env: bool) -> &'static str {
    match os {
        "macos" => "macos-app",
        "windows" => "windows-nsis",
        "linux" => {
            if has_appimage_env {
                "linux-appimage"
            } else {
                "linux-deb"
            }
        }
        _ => "other",
    }
}

/// Returns Tauri v2 updater target key (e.g. `darwin-aarch64`, `windows-x86_64`, `linux-x86_64`).
pub fn current_updater_target() -> String {
    tauri_plugin_updater::target().unwrap_or_else(|| {
        updater_target_for(std::env::consts::OS, std::env::consts::ARCH).to_string()
    })
}

pub fn updater_target_for(os: &str, arch: &str) -> &'static str {
    match (os, arch) {
        ("macos", "aarch64") => "darwin-aarch64",
        ("macos", "x86_64") => "darwin-x86_64",
        ("windows", "x86_64") => "windows-x86_64",
        ("windows", "aarch64") => "windows-aarch64",
        ("linux", "x86_64") => "linux-x86_64",
        ("linux", "aarch64") => "linux-aarch64",
        _ => "unknown",
    }
}

/// Strips optional leading `v`/`V` and parses a SemVer version.
pub fn parse_semver(raw: &str) -> Option<Version> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    Version::parse(trimmed).ok()
}

/// Returns true iff `latest` is strictly newer than `current` according to SemVer.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub fn normalize_version_str(raw: &str) -> String {
    raw.trim().trim_start_matches(['v', 'V']).to_string()
}

/// Selects the best direct installer asset for the given `(os, arch, package_format)`.
pub fn pick_installer_asset(
    assets: &[ReleaseAsset],
    os: &str,
    arch: &str,
    pkg_format: &str,
) -> Option<ReleaseAsset> {
    let is_sig_or_meta = |lower: &str| {
        lower.ends_with(".sig")
            || lower.ends_with(".json")
            || lower.ends_with(".txt")
            || lower.ends_with(".sha256")
            || lower.contains("sha256sums")
    };

    let arch_matches = |lower: &str| -> bool {
        match arch {
            "aarch64" => {
                lower.contains("aarch64") || lower.contains("arm64") || !lower.contains("x86_64")
            }
            "x86_64" => {
                lower.contains("x86_64")
                    || lower.contains("amd64")
                    || lower.contains("x64")
                    || (!lower.contains("arm64") && !lower.contains("aarch64"))
            }
            _ => true,
        }
    };

    let find_ext = |ext: &str| -> Option<ReleaseAsset> {
        assets
            .iter()
            .find(|a| {
                let lower = a.name.to_ascii_lowercase();
                !is_sig_or_meta(&lower) && lower.ends_with(ext) && arch_matches(&lower)
            })
            .cloned()
    };

    match os {
        "macos" => find_ext(".dmg").or_else(|| find_ext(".app.zip")),
        "windows" => find_ext("-setup.exe").or_else(|| find_ext(".exe")).or_else(|| find_ext(".msi")),
        "linux" => {
            if pkg_format == "linux-appimage" {
                find_ext(".appimage").or_else(|| find_ext(".deb"))
            } else {
                find_ext(".deb").or_else(|| find_ext(".appimage"))
            }
        }
        _ => None,
    }
}

/// Picks the signed `latest.json` manifest asset attached to a GitHub/Gitee release.
/// On Gitee, prefers `latest-gitee.json` (whose download URLs point to Gitee mirror) over `latest.json`.
pub fn pick_manifest_asset(assets: &[ReleaseAsset], prefer_gitee: bool) -> Option<String> {
    if prefer_gitee {
        if let Some(a) = assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("latest-gitee.json"))
        {
            return Some(a.download_url.clone());
        }
    }
    assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("latest.json"))
        .map(|a| a.download_url.clone())
}

pub fn pick_sha256sums_asset(assets: &[ReleaseAsset]) -> Option<String> {
    assets
        .iter()
        .find(|a| {
            let lower = a.name.to_ascii_lowercase();
            lower == "sha256sums.txt" || lower.starts_with("sha256sums-")
        })
        .map(|a| a.download_url.clone())
}

/// Parses a GitHub Releases `/releases/latest` JSON payload into a normalized `ParsedRelease`.
pub fn parse_github_release(
    json_str: &str,
    os: &str,
    arch: &str,
    pkg_format: &str,
) -> Result<ParsedRelease, String> {
    let raw: GithubReleaseRaw =
        serde_json::from_str(json_str).map_err(|e| format!("解析 GitHub Release 失败: {e}"))?;
    let assets: Vec<ReleaseAsset> = raw
        .assets
        .into_iter()
        .filter(|a| !a.name.is_empty() && !a.browser_download_url.is_empty())
        .map(|a| ReleaseAsset {
            name: a.name,
            download_url: a.browser_download_url,
            size: a.size,
        })
        .collect();
    let version = normalize_version_str(&raw.tag_name);
    let release_url = raw
        .html_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{GITHUB_RELEASES_PAGE}/tag/{}", raw.tag_name));
    Ok(ParsedRelease {
        version,
        tag_name: raw.tag_name,
        notes: raw.body.unwrap_or_default().trim().to_string(),
        published_at: raw.published_at,
        release_url,
        source_used: "github".into(),
        manifest_url: pick_manifest_asset(&assets, false),
        sha256sums_url: pick_sha256sums_asset(&assets),
        installer_asset: pick_installer_asset(&assets, os, arch, pkg_format),
    })
}

/// Parses a Gitee Releases `/releases/latest` JSON payload into a normalized `ParsedRelease`.
pub fn parse_gitee_release(
    json_str: &str,
    os: &str,
    arch: &str,
    pkg_format: &str,
) -> Result<ParsedRelease, String> {
    let raw: GiteeReleaseRaw =
        serde_json::from_str(json_str).map_err(|e| format!("解析 Gitee Release 失败: {e}"))?;
    let assets: Vec<ReleaseAsset> = raw
        .assets
        .into_iter()
        .filter(|a| {
            !a.name.is_empty()
                && !a.browser_download_url.is_empty()
                // Skip Gitee auto-generated source archive entries (`Source code (zip/tar.gz)`)
                && !a.name.to_ascii_lowercase().starts_with("source code")
        })
        .map(|a| ReleaseAsset {
            name: a.name,
            download_url: a.browser_download_url,
            size: None,
        })
        .collect();
    let version = normalize_version_str(&raw.tag_name);
    let release_url = format!("{GITEE_RELEASES_PAGE}/tag/{}", raw.tag_name);
    Ok(ParsedRelease {
        version,
        tag_name: raw.tag_name,
        notes: raw.body.unwrap_or_default().trim().to_string(),
        published_at: raw.created_at,
        release_url,
        source_used: "gitee".into(),
        manifest_url: pick_manifest_asset(&assets, true),
        sha256sums_url: pick_sha256sums_asset(&assets),
        installer_asset: pick_installer_asset(&assets, os, arch, pkg_format),
    })
}

/// Extracts the release tag from a GitHub redirect URL such as:
/// - `https://github.com/propriq/edge_tools/releases/download/v0.2.1/latest.json`
/// - `https://github.com/propriq/edge_tools/releases/tag/v0.2.1`
pub fn extract_github_tag_from_redirect_url(url: &str) -> Option<String> {
    let clean = url.split(['?', '#']).next().unwrap_or(url);
    for marker in ["/releases/download/", "/releases/tag/"] {
        if let Some(pos) = clean.find(marker) {
            let rest = &clean[pos + marker.len()..];
            let tag = rest.split('/').next().unwrap_or("").trim();
            if !tag.is_empty() && tag != "latest" {
                return Some(tag.to_string());
            }
        }
    }
    None
}

/// Parses GitHub's rate-limit-free `releases/expanded_assets/<tag>` HTML fragment to extract
/// direct download asset URLs (`.dmg`, `.deb`, `.AppImage`, `-setup.exe`, `SHA256SUMS.txt`, `latest.json`).
pub fn parse_github_expanded_assets(
    html: &str,
    tag_name: &str,
    os: &str,
    arch: &str,
    pkg_format: &str,
) -> ParsedRelease {
    let prefix = "/propriq/edge_tools/releases/download/";
    let mut assets: Vec<ReleaseAsset> = Vec::new();
    let mut cursor = html;
    while let Some(idx) = cursor.find(prefix) {
        let after = &cursor[idx..];
        let end = after
            .find(['"', '\'', '<', ' ', '\n', '\r'])
            .unwrap_or(after.len());
        let rel_path = &after[..end];
        if let Some(fname) = rel_path.rsplit('/').next().filter(|s| !s.is_empty()) {
            let full_url = format!("https://github.com{rel_path}");
            if !assets.iter().any(|a| a.download_url == full_url) {
                assets.push(ReleaseAsset {
                    name: fname.to_string(),
                    download_url: full_url,
                    size: None,
                });
            }
        }
        cursor = &after[end..];
    }

    let version = normalize_version_str(tag_name);
    ParsedRelease {
        version,
        tag_name: tag_name.to_string(),
        notes: String::new(),
        published_at: None,
        release_url: format!("{GITHUB_RELEASES_PAGE}/tag/{tag_name}"),
        source_used: "github".into(),
        manifest_url: pick_manifest_asset(&assets, false),
        sha256sums_url: pick_sha256sums_asset(&assets),
        installer_asset: pick_installer_asset(&assets, os, arch, pkg_format),
    }
}

/// Parses a Tauri `latest.json` manifest (e.g. custom LAN mirror or GitHub direct fallback).
pub fn parse_tauri_manifest(
    json_str: &str,
    manifest_url: &str,
    source_used: &str,
    target: &str,
) -> Result<(ParsedRelease, bool), String> {
    let raw: TauriLatestManifest =
        serde_json::from_str(json_str).map_err(|e| format!("解析 latest.json 清单失败: {e}"))?;
    let version = normalize_version_str(&raw.version);
    let tag_name = if raw.version.starts_with('v') {
        raw.version.clone()
    } else {
        format!("v{version}")
    };
    let platform_entry = raw.platforms.get(target);
    let has_signed_target = platform_entry
        .map(|p| !p.url.trim().is_empty() && !p.signature.trim().is_empty())
        .unwrap_or(false);
    let fallback_asset = platform_entry.and_then(|p| {
        let name = p
            .url
            .rsplit('/')
            .next()
            .unwrap_or("update-package")
            .split('?')
            .next()
            .unwrap_or("update-package")
            .to_string();
        if name.is_empty() {
            None
        } else {
            Some(ReleaseAsset {
                name,
                download_url: p.url.clone(),
                size: None,
            })
        }
    });
    let release_url = match source_used {
        "gitee" => format!("{GITEE_RELEASES_PAGE}/tag/{tag_name}"),
        "github" => format!("{GITHUB_RELEASES_PAGE}/tag/{tag_name}"),
        _ => manifest_url.to_string(),
    };
    Ok((
        ParsedRelease {
            version,
            tag_name,
            notes: raw.notes.unwrap_or_default().trim().to_string(),
            published_at: raw.pub_date,
            release_url,
            source_used: source_used.into(),
            manifest_url: Some(manifest_url.to_string()),
            sha256sums_url: None,
            installer_asset: fallback_asset,
        },
        has_signed_target,
    ))
}

/// Determines the safest, most capable install strategy for the current runtime & release.
pub fn resolve_install_mode(
    pkg_format: &str,
    has_signed_manifest_for_target: bool,
    has_pubkey: bool,
    has_installer_asset: bool,
) -> InstallMode {
    if pkg_format == "linux-deb" {
        return if has_installer_asset {
            InstallMode::DebInstaller
        } else {
            InstallMode::Manual
        };
    }
    let supports_in_app = matches!(pkg_format, "macos-app" | "windows-nsis" | "linux-appimage");
    if supports_in_app && has_signed_manifest_for_target && has_pubkey {
        return InstallMode::InApp;
    }
    if has_installer_asset {
        InstallMode::Installer
    } else {
        InstallMode::Manual
    }
}

/// Extracts the expected lowercase SHA-256 hex digest for `target_filename` from `SHA256SUMS.txt`.
pub fn parse_sha256sums(content: &str, target_filename: &str) -> Option<String> {
    let want = target_filename.trim();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let rest = parts.next()?;
        let fname = rest.trim_start_matches('*').rsplit('/').next().unwrap_or(rest);
        if fname == want && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_prerelease() {
        assert!(is_newer_version("0.2.1", "v0.2.2"));
        assert!(is_newer_version("0.2.1-beta.1", "0.2.1"));
        assert!(!is_newer_version("0.2.1", "v0.2.1"));
        assert!(!is_newer_version("0.3.0", "v0.2.9"));
        assert!(!is_newer_version("0.2.1", "0.2.1-rc.1"));
    }

    #[test]
    fn parses_gitee_release_prefers_latest_gitee_json_and_platform_installer() {
        let payload = r#"{
            "tag_name": "v0.2.2",
            "body": "- fix terminal reconnect cursor\n- add updater",
            "created_at": "2026-12-10T18:00:00+08:00",
            "assets": [
                {"name": "Source code (zip)", "browser_download_url": "https://gitee.com/src.zip"},
                {"name": "latest.json", "browser_download_url": "https://gitee.com/dl/latest.json"},
                {"name": "latest-gitee.json", "browser_download_url": "https://gitee.com/dl/latest-gitee.json"},
                {"name": "Edge-Tools_0.2.2_amd64.deb", "browser_download_url": "https://gitee.com/dl/Edge-Tools_0.2.2_amd64.deb"},
                {"name": "Edge-Tools_0.2.2_amd64.AppImage", "browser_download_url": "https://gitee.com/dl/Edge-Tools_0.2.2_amd64.AppImage"},
                {"name": "Edge-Tools_0.2.2_amd64.AppImage.sig", "browser_download_url": "https://gitee.com/dl/Edge-Tools_0.2.2_amd64.AppImage.sig"},
                {"name": "SHA256SUMS.txt", "browser_download_url": "https://gitee.com/dl/SHA256SUMS.txt"}
            ]
        }"#;

        let deb = parse_gitee_release(payload, "linux", "x86_64", "linux-deb").expect("deb parse");
        assert_eq!(deb.version, "0.2.2");
        assert_eq!(
            deb.manifest_url.as_deref(),
            Some("https://gitee.com/dl/latest-gitee.json")
        );
        assert_eq!(
            deb.installer_asset.as_ref().map(|a| a.name.as_str()),
            Some("Edge-Tools_0.2.2_amd64.deb")
        );
        assert_eq!(
            deb.sha256sums_url.as_deref(),
            Some("https://gitee.com/dl/SHA256SUMS.txt")
        );

        let appimg = parse_gitee_release(payload, "linux", "x86_64", "linux-appimage")
            .expect("appimage parse");
        assert_eq!(
            appimg.installer_asset.as_ref().map(|a| a.name.as_str()),
            Some("Edge-Tools_0.2.2_amd64.AppImage")
        );
    }

    #[test]
    fn resolve_install_mode_selects_in_app_vs_deb_vs_fallback() {
        assert_eq!(
            resolve_install_mode("macos-app", true, true, true),
            InstallMode::InApp
        );
        assert_eq!(
            resolve_install_mode("windows-nsis", true, true, true),
            InstallMode::InApp
        );
        assert_eq!(
            resolve_install_mode("linux-appimage", true, true, true),
            InstallMode::InApp
        );
        // Linux .deb NEVER uses in-app updater; always falls back to verified .deb installer
        assert_eq!(
            resolve_install_mode("linux-deb", true, true, true),
            InstallMode::DebInstaller
        );
        // Missing pubkey falls back gracefully to direct installer download
        assert_eq!(
            resolve_install_mode("macos-app", true, false, true),
            InstallMode::Installer
        );
        assert_eq!(
            resolve_install_mode("macos-app", false, false, false),
            InstallMode::Manual
        );
    }

    #[test]
    fn parses_sha256sums_in_standard_and_binary_star_formats() {
        let content = "\
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Edge-Tools_0.2.2_amd64.deb\n\
BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB *Edge-Tools_0.2.2_aarch64.dmg\n";
        assert_eq!(
            parse_sha256sums(content, "Edge-Tools_0.2.2_amd64.deb").as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(
            parse_sha256sums(content, "Edge-Tools_0.2.2_aarch64.dmg").as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert!(parse_sha256sums(content, "other.exe").is_none());
    }

    #[test]
    fn extracts_github_tag_and_parses_rate_limit_free_expanded_assets() {
        assert_eq!(
            extract_github_tag_from_redirect_url(
                "https://github.com/propriq/edge_tools/releases/download/v0.2.1/latest.json"
            )
            .as_deref(),
            Some("v0.2.1")
        );
        assert_eq!(
            extract_github_tag_from_redirect_url(
                "https://github.com/propriq/edge_tools/releases/tag/v0.2.2?foo=1"
            )
            .as_deref(),
            Some("v0.2.2")
        );
        assert_eq!(
            extract_github_tag_from_redirect_url(
                "https://github.com/propriq/edge_tools/releases/latest"
            ),
            None
        );

        let html = r#"
            <a href="/propriq/edge_tools/releases/download/v0.2.1/Edge.Tools_0.2.1_aarch64.dmg">dmg</a>
            <a href="/propriq/edge_tools/releases/download/v0.2.1/Edge.Tools_0.2.1_amd64.deb">deb</a>
            <a href="/propriq/edge_tools/releases/download/v0.2.1/SHA256SUMS.txt">sums</a>
        "#;
        let mac = parse_github_expanded_assets(html, "v0.2.1", "macos", "aarch64", "macos-app");
        assert_eq!(mac.version, "0.2.1");
        assert_eq!(
            mac.installer_asset.as_ref().map(|a| a.name.as_str()),
            Some("Edge.Tools_0.2.1_aarch64.dmg")
        );
        assert_eq!(
            mac.sha256sums_url.as_deref(),
            Some("https://github.com/propriq/edge_tools/releases/download/v0.2.1/SHA256SUMS.txt")
        );

        let deb = parse_github_expanded_assets(html, "v0.2.1", "linux", "x86_64", "linux-deb");
        assert_eq!(
            deb.installer_asset.as_ref().map(|a| a.name.as_str()),
            Some("Edge.Tools_0.2.1_amd64.deb")
        );
    }
}
