use super::require_trusted_window;
use crate::error::AppResult;
use tauri::{AppHandle, Webview};

/// Reads plain UTF-8 text from the OS system clipboard.
///
/// Bypasses WebView `navigator.clipboard.readText()` restrictions — in particular
/// Linux WebKitGTK 4.1 (X11 & Wayland) and macOS WKWebView where Async Clipboard
/// reads frequently reject with `NotAllowedError` inside custom-protocol webviews.
#[tauri::command]
pub async fn clipboard_read_text(app: AppHandle, caller: Webview) -> AppResult<String> {
    require_trusted_window(&caller)?;
    platform::read_text(app).await
}

/// Writes plain UTF-8 text to the OS system clipboard.
#[tauri::command]
pub async fn clipboard_write_text(
    app: AppHandle,
    caller: Webview,
    text: String,
) -> AppResult<()> {
    require_trusted_window(&caller)?;
    platform::write_text(app, text).await
}

#[cfg(target_os = "linux")]
mod platform {
    use crate::error::{AppError, AppResult};
    use std::time::Duration;
    use tauri::AppHandle;
    use tokio::sync::oneshot;

    const CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(2);

    pub async fn read_text(app: AppHandle) -> AppResult<String> {
        let (tx, rx) = oneshot::channel::<Result<String, String>>();
        app.run_on_main_thread(move || {
            if gdk::Display::default().is_none() {
                let _ = tx.send(Err("无法访问系统图形剪贴板".into()));
                return;
            }
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            // Asynchronous non-blocking GTK request works seamlessly on both X11
            // and Wayland (GNOME Mutter, KDE KWin, Sway) without nesting the GTK loop.
            clipboard.request_text(move |_cb, text| {
                let _ = tx.send(Ok(text.map(|s| s.to_string()).unwrap_or_default()));
            });
        })
        .map_err(|e| AppError::Io(format!("调度剪贴板读取失败: {e}")))?;

        match tokio::time::timeout(CLIPBOARD_TIMEOUT, rx).await {
            Ok(Ok(Ok(text))) => Ok(text),
            Ok(Ok(Err(msg))) => Err(AppError::Io(msg)),
            Ok(Err(_)) => Err(AppError::Io("剪贴板读取回调已取消".into())),
            Err(_) => Err(AppError::Io("读取系统剪贴板超时".into())),
        }
    }

    pub async fn write_text(app: AppHandle, text: String) -> AppResult<()> {
        let (tx, rx) = oneshot::channel::<Result<(), String>>();
        app.run_on_main_thread(move || {
            if gdk::Display::default().is_none() {
                let _ = tx.send(Err("无法访问系统图形剪贴板".into()));
                return;
            }
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            clipboard.set_text(&text);
            clipboard.store();
            let _ = tx.send(Ok(()));
        })
        .map_err(|e| AppError::Io(format!("调度剪贴板写入失败: {e}")))?;

        match tokio::time::timeout(CLIPBOARD_TIMEOUT, rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(msg))) => Err(AppError::Io(msg)),
            Ok(Err(_)) => Err(AppError::Io("剪贴板写入回调已取消".into())),
            Err(_) => Err(AppError::Io("写入系统剪贴板超时".into())),
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use crate::error::{AppError, AppResult};
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;
    use std::time::Duration;
    use tauri::AppHandle;
    use tokio::sync::oneshot;

    const CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(2);

    pub(crate) fn read_text_sync() -> String {
        let pb = NSPasteboard::generalPasteboard();
        pb.stringForType(unsafe { NSPasteboardTypeString })
            .map(|s| s.to_string())
            .unwrap_or_default()
    }

    pub(crate) fn write_text_sync(text: &str) -> Result<(), String> {
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        let ns = NSString::from_str(text);
        let ok = pb.setString_forType(&ns, unsafe { NSPasteboardTypeString });
        if ok {
            Ok(())
        } else {
            Err("写入 macOS 剪贴板失败".into())
        }
    }

    pub async fn read_text(app: AppHandle) -> AppResult<String> {
        let (tx, rx) = oneshot::channel::<String>();
        app.run_on_main_thread(move || {
            let _ = tx.send(read_text_sync());
        })
        .map_err(|e| AppError::Io(format!("调度剪贴板读取失败: {e}")))?;

        match tokio::time::timeout(CLIPBOARD_TIMEOUT, rx).await {
            Ok(Ok(text)) => Ok(text),
            Ok(Err(_)) => Err(AppError::Io("剪贴板读取回调已取消".into())),
            Err(_) => Err(AppError::Io("读取系统剪贴板超时".into())),
        }
    }

    pub async fn write_text(app: AppHandle, text: String) -> AppResult<()> {
        let (tx, rx) = oneshot::channel::<Result<(), String>>();
        app.run_on_main_thread(move || {
            let _ = tx.send(write_text_sync(&text));
        })
        .map_err(|e| AppError::Io(format!("调度剪贴板写入失败: {e}")))?;

        match tokio::time::timeout(CLIPBOARD_TIMEOUT, rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(msg))) => Err(AppError::Io(msg)),
            Ok(Err(_)) => Err(AppError::Io("剪贴板写入回调已取消".into())),
            Err(_) => Err(AppError::Io("写入系统剪贴板超时".into())),
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use crate::error::{AppError, AppResult};
    use std::ffi::c_void;
    use std::time::Duration;
    use tauri::AppHandle;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    fn open_clipboard_with_retry() -> Result<ClipboardGuard, String> {
        for attempt in 0..6 {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                return Ok(ClipboardGuard);
            }
            if attempt < 5 {
                std::thread::sleep(Duration::from_millis(12));
            }
        }
        Err("系统剪贴板正被其他程序占用".into())
    }

    fn read_text_sync() -> Result<String, String> {
        let _guard = open_clipboard_with_retry()?;
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT as u32) } == 0 {
            return Ok(String::new());
        }
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT as u32) };
        if handle.is_null() {
            return Ok(String::new());
        }
        let ptr = unsafe { GlobalLock(handle) } as *const u16;
        if ptr.is_null() {
            return Err("锁定 Windows 剪贴板内存失败".into());
        }
        let text = unsafe {
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(ptr, len);
            String::from_utf16_lossy(slice)
        };
        unsafe {
            GlobalUnlock(handle);
        }
        Ok(text)
    }

    fn write_text_sync(text: &str) -> Result<(), String> {
        let _guard = open_clipboard_with_retry()?;
        if unsafe { EmptyClipboard() } == 0 {
            return Err("清空 Windows 剪贴板失败".into());
        }
        let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = utf16.len() * std::mem::size_of::<u16>();
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) };
        if hmem.is_null() {
            return Err("分配 Windows 剪贴板内存失败".into());
        }
        let dst = unsafe { GlobalLock(hmem) } as *mut u16;
        if dst.is_null() {
            unsafe {
                GlobalFree(hmem);
            }
            return Err("锁定 Windows 剪贴板写入内存失败".into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), dst, utf16.len());
            GlobalUnlock(hmem);
        }
        let res = unsafe { SetClipboardData(CF_UNICODETEXT as u32, hmem as *mut c_void) };
        if res.is_null() {
            unsafe {
                GlobalFree(hmem);
            }
            return Err("写入 Windows 剪贴板失败".into());
        }
        // Ownership of `hmem` now belongs to the OS clipboard; do NOT free it.
        Ok(())
    }

    pub async fn read_text(_app: AppHandle) -> AppResult<String> {
        tokio::task::spawn_blocking(read_text_sync)
            .await
            .map_err(|e| AppError::Io(format!("读取剪贴板任务失败: {e}")))?
            .map_err(AppError::Io)
    }

    pub async fn write_text(_app: AppHandle, text: String) -> AppResult<()> {
        tokio::task::spawn_blocking(move || write_text_sync(&text))
            .await
            .map_err(|e| AppError::Io(format!("写入剪贴板任务失败: {e}")))?
            .map_err(AppError::Io)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    use crate::error::{AppError, AppResult};
    use tauri::AppHandle;

    pub async fn read_text(_app: AppHandle) -> AppResult<String> {
        Err(AppError::Io("当前平台不支持原生剪贴板读取".into()))
    }

    pub async fn write_text(_app: AppHandle, _text: String) -> AppResult<()> {
        Err(AppError::Io("当前平台不支持原生剪贴板写入".into()))
    }
}
