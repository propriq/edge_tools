#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
fn has_nvidia_drm_device() -> bool {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("card") || name_str.contains('-') {
            continue;
        }
        let driver_link = std::path::Path::new("/sys/class/drm")
            .join(name_str)
            .join("device/driver");
        let is_nvidia = std::fs::read_link(driver_link)
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .is_some_and(|drv| drv == "nvidia");
        if is_nvidia {
            return true;
        }
    }
    false
}

/// WebKitGTK 4.1 GPU/DMABUF guard on Linux:
/// - Pure Intel / AMD (no NVIDIA DRM device): keep native WebKitGTK DMABUF enabled.
/// - Any machine with an NVIDIA GPU (NVIDIA-only or Intel/AMD + NVIDIA hybrid):
///   prefer `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` over disabling the entire DMABUF renderer.
///   This keeps WebKitGTK's ThreadedCompositor, NVIDIA EGL/GLESv2, 8-thread Skia workers,
///   and off-main-thread scrolling active while avoiding Wayland Error 71 / GBM blank screens.
/// - Explicit escape hatch: `EDGE_TOOLS_SW_RENDER=1` or `WEBKIT_DISABLE_DMABUF_RENDERER=1`
///   forces full software rendering if an older driver/distro requires it.
#[cfg(target_os = "linux")]
fn configure_linux_webkit_gpu() {
    if std::env::var_os("EDGE_TOOLS_SW_RENDER").is_some_and(|v| v != "0") {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        return;
    }
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some()
        || std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_some()
    {
        return;
    }
    if has_nvidia_drm_device() {
        std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    configure_linux_webkit_gpu();

    edge_tools_desktop_lib::run();
}
