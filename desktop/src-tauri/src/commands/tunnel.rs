use super::{require_devweb_bar, require_main, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::storage::AppPreferences;
use crate::tunnel::{
    build_proxied_target_url, build_webrtc_init_script, format_devweb_display_url,
    normalize_web_path, normalize_web_scheme, BrowserTunnelInfo, DevWebWindowState,
    ForwardPurpose, ProxiedWebEntry, REMOTE_LOOPBACK_HOST,
};
use serde::Serialize;
#[cfg(target_os = "macos")]
use sha2::{Digest, Sha256};
use tauri::webview::{PageLoadEvent, WebviewBuilder};
use tauri::window::WindowBuilder;
#[cfg(not(target_os = "linux"))]
use tauri::Rect;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, Webview, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt;

const DEVWEB_BAR_HEIGHT: f64 = 42.0;
const DEVWEB_INIT_WIDTH: f64 = 1180.0;
const DEVWEB_INIT_HEIGHT: f64 = 740.0;

/// Pure-JS keyboard shortcut shim injected into sandboxed `devweb-page-*` webviews.
/// Security: uses zero Tauri IPC APIs (only standard `location.reload` / `history.back/forward`).
const DEVWEB_PAGE_SHORTCUT_JS: &str = r#"(function(){
  if (window.__edgeDevWebShortcutsInstalled) return;
  window.__edgeDevWebShortcutsInstalled = true;
  var isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  window.addEventListener("keydown", function(e) {
    if (e.defaultPrevented) return;
    var key = (e.key || "").toLowerCase();
    if (key === "f5" || ((isMac ? e.metaKey : e.ctrlKey) && !e.altKey && key === "r")) {
      e.preventDefault();
      window.location.reload();
      return;
    }
    var tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : "";
    var editing = tag === "INPUT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable);
    if (editing) return;
    if ((isMac && e.metaKey && !e.ctrlKey && !e.altKey && e.key === "[") || (!isMac && e.altKey && !e.ctrlKey && e.key === "ArrowLeft")) {
      e.preventDefault();
      window.history.back();
    } else if ((isMac && e.metaKey && !e.ctrlKey && !e.altKey && e.key === "]") || (!isMac && e.altKey && !e.ctrlKey && e.key === "ArrowRight")) {
      e.preventDefault();
      window.history.forward();
    }
  }, true);
})();"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevWebBarBootstrap {
    pub state: DevWebWindowState,
    pub preferences: AppPreferences,
    pub platform: String,
}

/// On macOS, `WKWebsiteDataStore.proxyConfigurations` and `dataStoreForIdentifier`
/// require macOS 14.0 Sonoma (Darwin 23+). Older macOS falls back to single-port TCP forward.
fn supports_webview_proxy() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_void};

        extern "C" {
            fn sysctlbyname(
                name: *const c_char,
                oldp: *mut c_void,
                oldlenp: *mut usize,
                newp: *mut c_void,
                newlen: usize,
            ) -> i32;
        }

        let mut buf = [0u8; 64];
        let mut len = buf.len();
        let rc = unsafe {
            sysctlbyname(
                c"kern.osrelease".as_ptr(),
                buf.as_mut_ptr().cast::<c_void>(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || len == 0 {
            return false;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(len);
        let release = std::str::from_utf8(&buf[..end]).unwrap_or("");
        let major = release
            .split('.')
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        major >= 23
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Deterministic RFC-4122 UUID derived from `device_id` so each remote device gets its own
/// isolated `WKWebsiteDataStore` on macOS (persists camera login cookies while keeping
/// `proxyConfigurations` strictly isolated from `"main"`, `"mqtt"`, and other devices).
#[cfg(target_os = "macos")]
fn device_data_store_uuid(device_id: &str) -> [u8; 16] {
    let digest = Sha256::digest(format!("edge-tools:devweb:{device_id}").as_bytes());
    let mut uuid = [0u8; 16];
    uuid.copy_from_slice(&digest[..16]);
    uuid[6] = (uuid[6] & 0x0f) | 0x40;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    uuid
}

#[cfg(not(target_os = "macos"))]
fn sanitize_dir_segment(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

fn sanitize_label_id(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

fn devweb_labels(tunnel_id: &str) -> (String, String, String) {
    let clean = sanitize_label_id(tunnel_id);
    (
        format!("devweb-win-{clean}"),
        format!("devweb-bar-{clean}"),
        format!("devweb-page-{clean}"),
    )
}

fn build_window_title(
    device_name: &str,
    remote_host: &str,
    remote_port: u16,
    scheme: &str,
    is_proxy: bool,
) -> String {
    let omit_port = (scheme == "http" && remote_port == 80)
        || (scheme == "https" && remote_port == 443);
    let target_desc = if remote_host != "127.0.0.1" {
        if omit_port {
            remote_host.to_string()
        } else {
            format!("{remote_host}:{remote_port}")
        }
    } else if omit_port {
        "127.0.0.1".to_string()
    } else {
        format!(":{remote_port}")
    };
    if is_proxy {
        format!("{device_name} · {target_desc} (设备网页 · 全代理)")
    } else {
        format!("{device_name} · {target_desc} (设备网页)")
    }
}

fn extract_path_with_query(url: &tauri::Url) -> String {
    let mut out = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    if let Some(q) = url.query() {
        out.push('?');
        out.push_str(q);
    }
    if let Some(f) = url.fragment() {
        out.push('#');
        out.push_str(f);
    }
    out
}

fn emit_tunnels_changed(app: &AppHandle, state: &AppCoreState) {
    if state.shutdown.is_cancelled() {
        return;
    }
    let count = state.tunnels.list_browser_tunnels().len();
    let _ = app.emit_to("main", "browser:tunnels-changed", count);
}

#[cfg(target_os = "macos")]
fn read_macos_top_inset_on_main(win: &tauri::Window) -> f64 {
    use objc2_app_kit::NSWindow;
    let Ok(ptr) = win.ns_window() else {
        return 0.0;
    };
    if ptr.is_null() {
        return 0.0;
    }
    unsafe {
        let ns_win = &*(ptr as *const NSWindow);
        let Some(content_view) = ns_win.contentView() else {
            return 0.0;
        };
        let content_h = content_view.frame().size.height;
        let layout_h = ns_win.contentLayoutRect().size.height;
        (content_h - layout_h).max(0.0).round()
    }
}

/// On macOS, Tauri's `TitleBarStyle::Visible` sets `NSFullSizeContentViewWindowMask`,
/// so `contentView`'s `y = 0` starts BEHIND the opaque titlebar (~28–32pt).
/// Reading `contentView.frame().size.height - contentLayoutRect.size.height` on the main thread
/// gives the exact live titlebar inset (0 in fullscreen) so child webviews never sit behind it.
fn window_top_inset(win: &tauri::Window) -> f64 {
    #[cfg(target_os = "macos")]
    {
        // Already on main thread (e.g. inside `WindowEvent::Resized`): read directly without deadlocking.
        if objc2_foundation::MainThreadMarker::new().is_some() {
            return read_macos_top_inset_on_main(win);
        }
        let win_clone = win.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let dispatch_res = win.run_on_main_thread(move || {
            let _ = tx.send(read_macos_top_inset_on_main(&win_clone));
        });
        if dispatch_res.is_ok() {
            return rx.recv().unwrap_or(0.0);
        }
        0.0
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
        0.0
    }
}

fn layout_devweb_children_with_size(
    app: &AppHandle,
    win_label: &str,
    bar_label: &str,
    page_label: &str,
    override_phys: Option<tauri::PhysicalSize<u32>>,
) {
    let Some(win) = app.get_window(win_label) else {
        return;
    };
    let phys = match override_phys {
        Some(s) if s.width > 0 && s.height > 0 => s,
        _ => match win.inner_size() {
            Ok(s) if s.width > 0 && s.height > 0 => s,
            _ => return,
        },
    };
    let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
    let lw = (phys.width as f64 / scale).floor().max(200.0);
    let lh = (phys.height as f64 / scale).floor().max(DEVWEB_BAR_HEIGHT + 40.0);
    let top_inset = window_top_inset(&win);
    let page_y = top_inset + DEVWEB_BAR_HEIGHT;
    let page_h = (lh - page_y).max(1.0);

    #[cfg(not(target_os = "linux"))]
    {
        if let Some(bar) = app.get_webview(bar_label) {
            let _ = bar.set_bounds(Rect {
                position: LogicalPosition::new(0.0, top_inset).into(),
                size: LogicalSize::new(lw, DEVWEB_BAR_HEIGHT).into(),
            });
        }
        if let Some(page) = app.get_webview(page_label) {
            let _ = page.set_bounds(Rect {
                position: LogicalPosition::new(0.0, page_y).into(),
                size: LogicalSize::new(lw, page_h).into(),
            });
        }
    }
    #[cfg(target_os = "linux")]
    {
        let _ = (bar_label, page_label, lw, page_y, page_h);
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_gtk_packing(
    bar_wv: &tauri::Webview,
    page_wv: &tauri::Webview,
) {
    use gtk::prelude::{BoxExt, Cast, WidgetExt};

    let _ = bar_wv.with_webview(|wv| {
        let widget = wv.inner();
        widget.set_size_request(-1, DEVWEB_BAR_HEIGHT as i32);
        if let Some(parent) = widget.parent() {
            if let Ok(vbox) = parent.downcast::<gtk::Box>() {
                vbox.set_child_packing(&widget, false, false, 0, gtk::PackType::Start);
            }
        }
    });
    let _ = page_wv.with_webview(|wv| {
        let widget = wv.inner();
        if let Some(parent) = widget.parent() {
            if let Ok(vbox) = parent.downcast::<gtk::Box>() {
                vbox.set_child_packing(&widget, true, true, 0, gtk::PackType::Start);
            }
        }
    });
}

/// Parse user-entered navigation bar text into `(scheme, host, port, path)`.
/// Supports:
/// - `192.168.123.161` -> default port 80 (or 443 when `default_scheme == "https"`)
/// - `https://192.168.1.64/live` -> https, 443, `/live`
/// - `:8080/cam` or `8080` -> `127.0.0.1:8080`
/// - `/settings?tab=1` -> keeps current `(default_scheme, fallback_host, fallback_port)`
fn parse_nav_target(
    raw: &str,
    default_scheme: &str,
    fallback_host: &str,
    fallback_port: u16,
) -> AppResult<(String, String, u16, String)> {
    let trimmed = raw.trim();
    let clean_default_scheme = normalize_web_scheme(Some(default_scheme));

    if trimmed.is_empty() {
        let port = if clean_default_scheme == "https" {
            443
        } else {
            80
        };
        return Ok((clean_default_scheme, "127.0.0.1".into(), port, "/".into()));
    }

    // Relative path shortcut: `/foo` keeps current host & port
    if trimmed.starts_with('/') {
        return Ok((
            clean_default_scheme,
            fallback_host.to_string(),
            fallback_port,
            trimmed.to_string(),
        ));
    }

    // Port-only shortcut: `8080` or `:8080/live`
    if let Some(rest) = trimmed.strip_prefix(':') {
        let candidate = format!("{clean_default_scheme}://127.0.0.1:{rest}");
        return parse_full_url(&candidate);
    }
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        let port: u16 = trimmed
            .parse()
            .map_err(|_| AppError::InvalidInput("端口号必须在 1 - 65535 之间".into()))?;
        if port == 0 {
            return Err(AppError::InvalidInput("端口号必须在 1 - 65535 之间".into()));
        }
        return Ok((clean_default_scheme, "127.0.0.1".into(), port, "/".into()));
    }

    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("{clean_default_scheme}://{trimmed}")
    };
    parse_full_url(&with_scheme)
}

fn parse_full_url(url_str: &str) -> AppResult<(String, String, u16, String)> {
    let parsed = tauri::Url::parse(url_str)
        .map_err(|e| AppError::InvalidInput(format!("地址格式无效: {e}")))?;
    let scheme = normalize_web_scheme(Some(parsed.scheme()));
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| AppError::InvalidInput("缺少目标主机地址".into()))?;
    let host = if raw_host.eq_ignore_ascii_case(REMOTE_LOOPBACK_HOST)
        || raw_host.eq_ignore_ascii_case("localhost.edge-local")
        || raw_host.eq_ignore_ascii_case("localhost")
    {
        "127.0.0.1".to_string()
    } else {
        raw_host.trim_matches(['[', ']']).to_string()
    };
    let port = parsed
        .port()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });
    if port == 0 {
        return Err(AppError::InvalidInput("端口号必须在 1 - 65535 之间".into()));
    }
    let path = extract_path_with_query(&parsed);
    Ok((scheme, host, port, path))
}

#[allow(clippy::too_many_arguments)]
fn spawn_devweb_multi_window(
    app: &AppHandle,
    state: &AppCoreState,
    initial_state: DevWebWindowState,
    external_url: tauri::Url,
    proxy_url: Option<tauri::Url>,
    extra_init_js: Option<String>,
    device_id_for_store: Option<String>,
    on_destroy: Box<dyn FnOnce() + Send + 'static>,
) -> AppResult<()> {
    let win_label = initial_state.win_label.clone();
    let bar_label = initial_state.bar_label.clone();
    let page_label = initial_state.page_label.clone();
    #[cfg(target_os = "macos")]
    let device_name_for_auth = initial_state.device_name.clone();
    let title = build_window_title(
        &initial_state.device_name,
        &initial_state.remote_host,
        initial_state.remote_port,
        &initial_state.scheme,
        initial_state.mode == "proxy",
    );

    let win = WindowBuilder::new(app, &win_label)
        .title(title)
        .inner_size(DEVWEB_INIT_WIDTH, DEVWEB_INIT_HEIGHT)
        .min_inner_size(520.0, 360.0)
        .center()
        .build()
        .map_err(|e| AppError::Internal(format!("创建设备网页窗口失败: {e}")))?;

    let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
    let (lw, lh) = match win.inner_size() {
        Ok(phys) if phys.width > 0 && phys.height > 0 => (
            (phys.width as f64 / scale).floor().max(320.0),
            (phys.height as f64 / scale).floor().max(DEVWEB_BAR_HEIGHT + 120.0),
        ),
        _ => (DEVWEB_INIT_WIDTH, DEVWEB_INIT_HEIGHT),
    };
    let top_inset = window_top_inset(&win);
    let page_y = top_inset + DEVWEB_BAR_HEIGHT;
    let page_h = (lh - page_y).max(1.0);

    // Register state BEFORE mounting bar webview so its immediate bootstrap finds it
    state
        .devweb_windows
        .lock()
        .unwrap()
        .insert(bar_label.clone(), initial_state);

    // 1. Trusted top navigation bar webview (devweb-bar-*)
    let bar_builder =
        WebviewBuilder::new(&bar_label, WebviewUrl::App("index.html?view=devweb-bar".into()));
    let bar_wv = match win.add_child(
        bar_builder,
        LogicalPosition::new(0.0, top_inset),
        LogicalSize::new(lw, DEVWEB_BAR_HEIGHT),
    ) {
        Ok(wv) => wv,
        Err(e) => {
            state.devweb_windows.lock().unwrap().remove(&bar_label);
            let _ = win.destroy();
            return Err(AppError::Internal(format!("创建设备网页工具栏失败: {e}")));
        }
    };

    // 2. Strictly sandboxed external content webview (devweb-page-*, zero Tauri IPC)
    let app_for_load = app.clone();
    let state_for_load = state.clone();
    let bar_for_load = bar_label.clone();
    let win_for_load = win_label.clone();

    #[cfg(target_os = "macos")]
    let initial_page_url =
        tauri::Url::parse("about:blank").expect("static about:blank URL must be valid");
    #[cfg(not(target_os = "macos"))]
    let initial_page_url = external_url;

    let mut page_builder = WebviewBuilder::new(&page_label, WebviewUrl::External(initial_page_url))
        .initialization_script(DEVWEB_PAGE_SHORTCUT_JS)
        .on_page_load(move |_wv, payload| {
            let loaded_url = payload.url();
            let url_str = loaded_url.as_str().to_string();
            if url_str == "about:blank" {
                return;
            }
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            let updated = {
                let mut guard = state_for_load.devweb_windows.lock().unwrap();
                if let Some(entry) = guard.get_mut(&bar_for_load) {
                    entry.loading = loading;
                    if url_str.starts_with("http://") || url_str.starts_with("https://") {
                        entry.current_url = url_str;
                        let new_path = extract_path_with_query(loaded_url);
                        entry.path = new_path;
                        if entry.mode == "proxy" {
                            entry.scheme = normalize_web_scheme(Some(loaded_url.scheme()));
                            if let Some(h) = loaded_url.host_str() {
                                entry.remote_host = if h.eq_ignore_ascii_case(REMOTE_LOOPBACK_HOST)
                                    || h.eq_ignore_ascii_case("localhost.edge-local")
                                {
                                    "127.0.0.1".to_string()
                                } else {
                                    h.trim_matches(['[', ']']).to_string()
                                };
                            }
                            entry.remote_port = loaded_url.port().unwrap_or(
                                if entry.scheme == "https" { 443 } else { 80 },
                            );
                        }
                        entry.display_url = format_devweb_display_url(
                            &entry.scheme,
                            &entry.remote_host,
                            entry.remote_port,
                            &entry.path,
                        );
                    }
                    Some(entry.clone())
                } else {
                    None
                }
            };
            if let Some(st) = updated {
                if let Some(w) = app_for_load.get_window(&win_for_load) {
                    let _ = w.set_title(&build_window_title(
                        &st.device_name,
                        &st.remote_host,
                        st.remote_port,
                        &st.scheme,
                        st.mode == "proxy",
                    ));
                }
                let _ = app_for_load.emit_to(&bar_for_load, "devweb:state", st);
            }
        });

    if let Some(px) = proxy_url {
        page_builder = page_builder.proxy_url(px);
    }
    if let Some(js) = extra_init_js {
        page_builder = page_builder.initialization_script_for_all_frames(js);
    }
    if let Some(ref did) = device_id_for_store {
        #[cfg(target_os = "macos")]
        {
            page_builder = page_builder.data_store_identifier(device_data_store_uuid(did));
        }
        #[cfg(not(target_os = "macos"))]
        {
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                let profile_dir = cache_dir
                    .join("devweb-profiles")
                    .join(sanitize_dir_segment(did));
                let _ = std::fs::create_dir_all(&profile_dir);
                page_builder = page_builder.data_directory(profile_dir);
            }
        }
    }

    let page_wv = match win.add_child(
        page_builder,
        LogicalPosition::new(0.0, page_y),
        LogicalSize::new(lw, page_h),
    ) {
        Ok(wv) => wv,
        Err(e) => {
            state.devweb_windows.lock().unwrap().remove(&bar_label);
            let _ = win.destroy();
            return Err(AppError::Internal(format!("创建设备网页视图失败: {e}")));
        }
    };

    #[cfg(target_os = "macos")]
    super::devweb_auth::attach_devweb_auth_delegate(
        &page_wv,
        page_label.clone(),
        device_name_for_auth,
        external_url,
    );

    #[cfg(target_os = "linux")]
    configure_linux_gtk_packing(&bar_wv, &page_wv);
    #[cfg(not(target_os = "linux"))]
    let _ = (&bar_wv, &page_wv);

    // Re-sync bounds on resize / HiDPI scale change, and release resources on Destroyed
    let app_ev = app.clone();
    let state_ev = state.clone();
    let win_ev = win_label.clone();
    let bar_ev = bar_label.clone();
    let page_ev = page_label.clone();
    let destroy_cb = std::sync::Mutex::new(Some(on_destroy));

    win.on_window_event(move |event| match event {
        tauri::WindowEvent::Resized(size) => {
            layout_devweb_children_with_size(&app_ev, &win_ev, &bar_ev, &page_ev, Some(*size));
        }
        tauri::WindowEvent::ScaleFactorChanged { .. } => {
            layout_devweb_children_with_size(&app_ev, &win_ev, &bar_ev, &page_ev, None);
        }
        tauri::WindowEvent::Destroyed => {
            state_ev.devweb_windows.lock().unwrap().remove(&bar_ev);
            #[cfg(target_os = "macos")]
            {
                let page_for_cleanup = page_ev.clone();
                let _ = app_ev.run_on_main_thread(move || {
                    super::devweb_auth::detach_devweb_auth_delegate(&page_for_cleanup);
                });
            }
            if let Some(cb) = destroy_cb.lock().unwrap().take() {
                cb();
            }
        }
        _ => {}
    });

    // Immediately enforce exact bounds after both children mount (plus a short post-layout pass
    // in case the OS window manager constrains the frame right after initial display).
    layout_devweb_children_with_size(app, &win_label, &bar_label, &page_label, None);
    let app_post = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        layout_devweb_children_with_size(&app_post, &win_label, &bar_label, &page_label, None);
    });

    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_open_device_web(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    remote_host: Option<String>,
    remote_port: u16,
    path: Option<String>,
    scheme: Option<String>,
    open_external: Option<bool>,
    proxy_mode: Option<bool>,
) -> AppResult<BrowserTunnelInfo> {
    require_main(&caller)?;
    let dev = state.storage.get_device(&device_id)?;
    let clean_scheme = normalize_web_scheme(scheme.as_deref());
    let clean_path = normalize_web_path(path.as_deref());
    let clean_host = remote_host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();

    // External system browser always uses classic single-port TCP forward since
    // Chrome/Safari do not inherit per-window Tauri SOCKS5 proxy settings.
    if open_external.unwrap_or(false) {
        let forward = state
            .tunnels
            .ensure_forward(
                &device_id,
                ForwardPurpose::BrowserWeb,
                Some(&clean_host),
                remote_port,
            )
            .await?;
        state
            .tunnels
            .update_web_hint(&forward.forward_id, &clean_scheme, &clean_path);
        let info =
            BrowserTunnelInfo::from_forward(&forward, Some(&clean_scheme), Some(&clean_path));
        app.opener()
            .open_url(&info.local_url, None::<String>)
            .map_err(|e| AppError::Io(format!("打开系统浏览器失败: {e}")))?;
        emit_tunnels_changed(&app, state.inner());
        return Ok(info);
    }

    let use_proxy = proxy_mode.unwrap_or(true) && supports_webview_proxy();
    if use_proxy {
        return open_proxied_device_web(
            &app,
            state.inner(),
            &dev.name,
            &device_id,
            &clean_host,
            remote_port,
            &clean_scheme,
            &clean_path,
        )
        .await;
    }

    // Classic single-port TCP forward mode (explicitly selected or macOS < 14 fallback)
    let forward = state
        .tunnels
        .ensure_forward(
            &device_id,
            ForwardPurpose::BrowserWeb,
            Some(&clean_host),
            remote_port,
        )
        .await?;
    state
        .tunnels
        .update_web_hint(&forward.forward_id, &clean_scheme, &clean_path);
    let mut info =
        BrowserTunnelInfo::from_forward(&forward, Some(&clean_scheme), Some(&clean_path));
    info.has_window = true;

    let (win_label, bar_label, page_label) = devweb_labels(&info.tunnel_id);
    let url: tauri::Url = info
        .local_url
        .parse()
        .map_err(|e| AppError::InvalidInput(format!("无效 URL: {e}")))?;

    if let Some(existing_win) = app.get_window(&win_label) {
        if let Some(page) = app.get_webview(&page_label) {
            let _ = page.navigate(url);
        }
        let _ = existing_win.unminimize();
        let _ = existing_win.show();
        let _ = existing_win.set_focus();
        emit_tunnels_changed(&app, state.inner());
        return Ok(info);
    }

    let display_url =
        format_devweb_display_url(&clean_scheme, &clean_host, remote_port, &clean_path);
    let initial_state = DevWebWindowState {
        tunnel_id: info.tunnel_id.clone(),
        win_label,
        bar_label,
        page_label,
        device_id: device_id.clone(),
        device_name: dev.name.clone(),
        mode: "forward".to_string(),
        is_direct_local: forward.is_direct_local,
        current_url: info.local_url.clone(),
        display_url,
        remote_host: clean_host,
        remote_port,
        scheme: clean_scheme,
        path: clean_path,
        loading: true,
        zoom: 1.0,
    };

    let app_destroy = app.clone();
    let state_destroy = state.inner().clone();
    let fid = info.tunnel_id.clone();

    spawn_devweb_multi_window(
        &app,
        state.inner(),
        initial_state,
        url,
        None,
        None,
        None,
        Box::new(move || {
            tauri::async_runtime::spawn(async move {
                state_destroy.tunnels.close_forward(&fid).await;
                emit_tunnels_changed(&app_destroy, &state_destroy);
            });
        }),
    )?;

    emit_tunnels_changed(&app, state.inner());
    Ok(info)
}

#[allow(clippy::too_many_arguments)]
async fn open_proxied_device_web(
    app: &AppHandle,
    state: &AppCoreState,
    device_name: &str,
    device_id: &str,
    remote_host: &str,
    remote_port: u16,
    scheme: &str,
    path: &str,
) -> AppResult<BrowserTunnelInfo> {
    let tunnel_id = format!("px-{device_id}-{remote_host}-{remote_port}");
    let (win_label, bar_label, page_label) = devweb_labels(&tunnel_id);

    // Acquire or reuse the per-device SOCKS5 proxy
    let proxy = state.tunnels.acquire_device_proxy(device_id).await?;
    let target_url_str = build_proxied_target_url(
        scheme,
        remote_host,
        remote_port,
        path,
        proxy.is_direct_local,
    );
    let url: tauri::Url = match target_url_str.parse() {
        Ok(u) => u,
        Err(e) => {
            if !proxy.is_direct_local {
                state.tunnels.release_device_proxy(device_id).await;
            }
            return Err(AppError::InvalidInput(format!("无效 URL: {e}")));
        }
    };

    let info = BrowserTunnelInfo {
        tunnel_id: tunnel_id.clone(),
        device_id: device_id.to_string(),
        remote_host: remote_host.to_string(),
        remote_port,
        local_port: proxy.local_port,
        scheme: scheme.to_string(),
        local_url: target_url_str.clone(),
        mode: "proxy".to_string(),
        has_window: true,
    };

    // Reuse existing open window without double-counting the proxy refcount
    if let Some(existing_win) = app.get_window(&win_label) {
        if !proxy.is_direct_local {
            state.tunnels.release_device_proxy(device_id).await;
        }
        if let Some(page) = app.get_webview(&page_label) {
            let _ = page.navigate(url);
        }
        let _ = existing_win.unminimize();
        let _ = existing_win.show();
        let _ = existing_win.set_focus();
        emit_tunnels_changed(app, state);
        return Ok(info);
    }

    let mut webrtc_token: Option<String> = None;
    let mut proxy_url_opt: Option<tauri::Url> = None;
    let mut webrtc_js: Option<String> = None;
    let mut store_device_id: Option<String> = None;

    if !proxy.is_direct_local {
        let proxy_url: tauri::Url = proxy
            .socks5_url()
            .parse()
            .map_err(|e| AppError::Internal(format!("无效代理地址: {e}")))?;

        let webrtc_handle = match state.tunnels.create_webrtc_session(device_id).await {
            Ok(h) => h,
            Err(err) => {
                state.tunnels.release_device_proxy(device_id).await;
                return Err(err);
            }
        };
        webrtc_js = Some(build_webrtc_init_script(&webrtc_handle));
        webrtc_token = Some(webrtc_handle.token);
        proxy_url_opt = Some(proxy_url);
        store_device_id = Some(device_id.to_string());
    }

    let display_url = format_devweb_display_url(scheme, remote_host, remote_port, path);
    let initial_state = DevWebWindowState {
        tunnel_id: tunnel_id.clone(),
        win_label: win_label.clone(),
        bar_label,
        page_label,
        device_id: device_id.to_string(),
        device_name: device_name.to_string(),
        mode: "proxy".to_string(),
        is_direct_local: proxy.is_direct_local,
        current_url: target_url_str,
        display_url,
        remote_host: remote_host.to_string(),
        remote_port,
        scheme: scheme.to_string(),
        path: path.to_string(),
        loading: true,
        zoom: 1.0,
    };

    let app_destroy = app.clone();
    let state_destroy = state.clone();
    let tid_destroy = tunnel_id.clone();

    if let Err(err) = spawn_devweb_multi_window(
        app,
        state,
        initial_state,
        url,
        proxy_url_opt,
        webrtc_js,
        store_device_id,
        Box::new(move || {
            tauri::async_runtime::spawn(async move {
                state_destroy.tunnels.close_proxied_web(&tid_destroy).await;
                emit_tunnels_changed(&app_destroy, &state_destroy);
            });
        }),
    ) {
        if let Some(tok) = webrtc_token.as_deref() {
            state.tunnels.close_webrtc_session(tok);
        }
        if !proxy.is_direct_local {
            state.tunnels.release_device_proxy(device_id).await;
        }
        return Err(err);
    }

    state.tunnels.register_proxied_web(ProxiedWebEntry {
        tunnel_id,
        win_label,
        info: info.clone(),
        webrtc_token,
        has_proxy_ref: !proxy.is_direct_local,
    });

    emit_tunnels_changed(app, state);
    Ok(info)
}

#[tauri::command]
pub async fn browser_list_tunnels(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<Vec<BrowserTunnelInfo>> {
    require_main(&caller)?;
    let mut list = state.tunnels.list_browser_tunnels();
    let open_tids: std::collections::HashSet<String> = state
        .devweb_windows
        .lock()
        .unwrap()
        .values()
        .map(|w| w.tunnel_id.clone())
        .collect();
    for item in &mut list {
        item.has_window = open_tids.contains(&item.tunnel_id);
    }
    Ok(list)
}

#[tauri::command]
pub async fn browser_focus_tunnel(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    tunnel_id: String,
) -> AppResult<bool> {
    require_main(&caller)?;
    let win_label = state
        .devweb_windows
        .lock()
        .unwrap()
        .values()
        .find(|w| w.tunnel_id == tunnel_id)
        .map(|w| w.win_label.clone());
    if let Some(label) = win_label {
        if let Some(win) = app.get_window(&label) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
pub async fn browser_close_tunnel(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    tunnel_id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    let win_label_from_map = state
        .devweb_windows
        .lock()
        .unwrap()
        .values()
        .find(|w| w.tunnel_id == tunnel_id)
        .map(|w| w.win_label.clone());

    if let Some(win_label) = state.tunnels.close_proxied_web(&tunnel_id).await {
        if let Some(win) = app.get_window(&win_label) {
            let _ = win.close();
        }
    } else {
        if let Some(wl) = win_label_from_map {
            if let Some(win) = app.get_window(&wl) {
                let _ = win.close();
            }
        }
        state.tunnels.close_forward(&tunnel_id).await;
    }
    emit_tunnels_changed(&app, state.inner());
    Ok(())
}

#[tauri::command]
pub async fn devweb_bar_bootstrap(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<DevWebBarBootstrap> {
    let bar_label = require_devweb_bar(&caller)?;
    let win_state = state
        .devweb_windows
        .lock()
        .unwrap()
        .get(&bar_label)
        .cloned()
        .ok_or_else(|| AppError::NotFound("未找到对应的设备网页窗口状态".into()))?;
    let preferences = state.storage.get_preferences()?;
    Ok(DevWebBarBootstrap {
        state: win_state,
        preferences,
        platform: std::env::consts::OS.to_string(),
    })
}

#[tauri::command]
pub async fn devweb_bar_action(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    action: String,
    url: Option<String>,
    zoom: Option<f64>,
) -> AppResult<DevWebWindowState> {
    let bar_label = require_devweb_bar(&caller)?;
    let current = state
        .devweb_windows
        .lock()
        .unwrap()
        .get(&bar_label)
        .cloned()
        .ok_or_else(|| AppError::NotFound("设备网页窗口已关闭".into()))?;

    let page_wv = app
        .get_webview(&current.page_label)
        .ok_or_else(|| AppError::NotFound("设备网页内容视图不可用".into()))?;

    match action.as_str() {
        "back" => {
            let _ = page_wv.eval("window.history.back()");
            Ok(current)
        }
        "forward" => {
            let _ = page_wv.eval("window.history.forward()");
            Ok(current)
        }
        "reload" => {
            {
                if let Some(entry) = state.devweb_windows.lock().unwrap().get_mut(&bar_label) {
                    entry.loading = true;
                }
            }
            page_wv
                .reload()
                .map_err(|e| AppError::Internal(format!("刷新页面失败: {e}")))?;
            let updated = state
                .devweb_windows
                .lock()
                .unwrap()
                .get(&bar_label)
                .cloned()
                .unwrap_or(current);
            let _ = app.emit_to(&bar_label, "devweb:state", updated.clone());
            Ok(updated)
        }
        "focus_page" => {
            let _ = page_wv.set_focus();
            Ok(current)
        }
        "zoom" => {
            let factor = zoom.unwrap_or(1.0).clamp(0.5, 2.0);
            page_wv
                .set_zoom(factor)
                .map_err(|e| AppError::Internal(format!("调整缩放失败: {e}")))?;
            let updated = {
                let mut guard = state.devweb_windows.lock().unwrap();
                if let Some(entry) = guard.get_mut(&bar_label) {
                    entry.zoom = factor;
                    entry.clone()
                } else {
                    current
                }
            };
            let _ = app.emit_to(&bar_label, "devweb:state", updated.clone());
            Ok(updated)
        }
        "navigate" => {
            let raw = url.as_deref().unwrap_or("");
            let (scheme, host, port, path) =
                parse_nav_target(raw, &current.scheme, &current.remote_host, current.remote_port)?;

            let target_url_str = if current.mode == "proxy" {
                build_proxied_target_url(&scheme, &host, port, &path, current.is_direct_local)
            } else {
                let fwd = state
                    .tunnels
                    .ensure_forward(
                        &current.device_id,
                        ForwardPurpose::BrowserWeb,
                        Some(&host),
                        port,
                    )
                    .await?;
                state
                    .tunnels
                    .update_web_hint(&fwd.forward_id, &scheme, &path);
                BrowserTunnelInfo::from_forward(&fwd, Some(&scheme), Some(&path)).local_url
            };

            let parsed_url: tauri::Url = target_url_str
                .parse()
                .map_err(|e| AppError::InvalidInput(format!("无效 URL: {e}")))?;
            page_wv
                .navigate(parsed_url)
                .map_err(|e| AppError::Internal(format!("页面跳转失败: {e}")))?;

            let display_url = format_devweb_display_url(&scheme, &host, port, &path);
            let updated = {
                let mut guard = state.devweb_windows.lock().unwrap();
                if let Some(entry) = guard.get_mut(&bar_label) {
                    entry.scheme = scheme.clone();
                    entry.remote_host = host.clone();
                    entry.remote_port = port;
                    entry.path = path.clone();
                    entry.current_url = target_url_str.clone();
                    entry.display_url = display_url;
                    entry.loading = true;
                    entry.clone()
                } else {
                    current
                }
            };

            if updated.mode == "proxy" {
                let updated_info = BrowserTunnelInfo {
                    tunnel_id: updated.tunnel_id.clone(),
                    device_id: updated.device_id.clone(),
                    remote_host: host.clone(),
                    remote_port: port,
                    local_port: 0,
                    scheme: scheme.clone(),
                    local_url: target_url_str,
                    mode: "proxy".to_string(),
                    has_window: true,
                };
                state
                    .tunnels
                    .update_proxied_web_info(&updated.tunnel_id, updated_info);
            }
            if let Some(w) = app.get_window(&updated.win_label) {
                let _ = w.set_title(&build_window_title(
                    &updated.device_name,
                    &updated.remote_host,
                    updated.remote_port,
                    &updated.scheme,
                    updated.mode == "proxy",
                ));
            }
            let _ = app.emit_to(&bar_label, "devweb:state", updated.clone());
            Ok(updated)
        }
        "open_external" => {
            let fwd = state
                .tunnels
                .ensure_forward(
                    &current.device_id,
                    ForwardPurpose::BrowserWeb,
                    Some(&current.remote_host),
                    current.remote_port,
                )
                .await?;
            state
                .tunnels
                .update_web_hint(&fwd.forward_id, &current.scheme, &current.path);
            let info = BrowserTunnelInfo::from_forward(
                &fwd,
                Some(&current.scheme),
                Some(&current.path),
            );
            app.opener()
                .open_url(&info.local_url, None::<String>)
                .map_err(|e| AppError::Io(format!("打开系统浏览器失败: {e}")))?;
            emit_tunnels_changed(&app, state.inner());
            Ok(current)
        }
        other => Err(AppError::InvalidInput(format!("不支持的导航操作: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_omni_navigation_inputs_with_default_ports() {
        assert_eq!(
            parse_nav_target("192.168.123.161", "http", "127.0.0.1", 8080).unwrap(),
            ("http".into(), "192.168.123.161".into(), 80, "/".into())
        );
        assert_eq!(
            parse_nav_target("https://192.168.1.64/live?cam=1", "http", "127.0.0.1", 80).unwrap(),
            (
                "https".into(),
                "192.168.1.64".into(),
                443,
                "/live?cam=1".into()
            )
        );
        assert_eq!(
            parse_nav_target(":8080/dashboard", "http", "192.168.1.10", 80).unwrap(),
            ("http".into(), "127.0.0.1".into(), 8080, "/dashboard".into())
        );
        assert_eq!(
            parse_nav_target("9000", "http", "192.168.1.10", 80).unwrap(),
            ("http".into(), "127.0.0.1".into(), 9000, "/".into())
        );
        assert_eq!(
            parse_nav_target("/settings", "https", "192.168.1.64", 8443).unwrap(),
            ("https".into(), "192.168.1.64".into(), 8443, "/settings".into())
        );
        assert_eq!(
            parse_nav_target("http://device.edge-local:8080/a", "http", "127.0.0.1", 80).unwrap(),
            ("http".into(), "127.0.0.1".into(), 8080, "/a".into())
        );
    }
}
