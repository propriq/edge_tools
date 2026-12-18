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

/// Restores the caller's original `LD_LIBRARY_PATH` after our host-first
/// Linux AppImage `AppRun` has already guided `ld-linux` to bind the host's
/// native GTK3 / WebKitGTK libraries (overriding `DT_RUNPATH=$ORIGIN/../lib`).
/// Doing this before spawning any threads ensures embedded local terminals,
/// `xdg-open`, and external tools never inherit system library overrides.
#[cfg(target_os = "linux")]
fn restore_appimage_ld_library_path() {
    if std::env::var_os("EDGE_TOOLS_RESTORE_LD_LIBRARY_PATH").is_none_or(|v| v != "1") {
        return;
    }
    std::env::remove_var("EDGE_TOOLS_RESTORE_LD_LIBRARY_PATH");
    let was_set =
        std::env::var_os("EDGE_TOOLS_ORIG_LD_LIBRARY_PATH_SET").is_some_and(|v| v == "1");
    let orig = std::env::var_os("EDGE_TOOLS_ORIG_LD_LIBRARY_PATH");
    std::env::remove_var("EDGE_TOOLS_ORIG_LD_LIBRARY_PATH_SET");
    std::env::remove_var("EDGE_TOOLS_ORIG_LD_LIBRARY_PATH");
    if was_set {
        std::env::set_var("LD_LIBRARY_PATH", orig.unwrap_or_default());
    } else {
        std::env::remove_var("LD_LIBRARY_PATH");
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    {
        restore_appimage_ld_library_path();
        configure_linux_webkit_gpu();
    }

    edge_tools_desktop_lib::run();
}
