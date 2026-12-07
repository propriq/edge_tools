use crate::tunnel::REMOTE_LOOPBACK_HOST;

/// Returns `true` when the `NSURLProtectionSpace.authenticationMethod` string
/// represents an interactive username/password HTTP authentication challenge.
pub(crate) fn is_credential_auth_method_name(method: &str) -> bool {
    matches!(
        method,
        "NSURLAuthenticationMethodHTTPBasic"
            | "NSURLAuthenticationMethodHTTPDigest"
            | "NSURLAuthenticationMethodDefault"
            | "NSURLAuthenticationMethodNTLM"
            | "NSURLAuthenticationMethodNegotiate"
    )
}

/// Format a human-friendly target description for the HTTP auth prompt,
/// mapping our internal virtual loopback alias (`device.edge-local`) back to `127.0.0.1`.
pub(crate) fn format_auth_display_target(
    protocol: Option<&str>,
    host: &str,
    port: i64,
    device_name: &str,
) -> String {
    let scheme = match protocol.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => p.to_ascii_lowercase(),
        None => "http".to_string(),
    };
    let trimmed_host = host.trim();
    let display_host = if trimmed_host.is_empty()
        || trimmed_host.eq_ignore_ascii_case(REMOTE_LOOPBACK_HOST)
        || trimmed_host.eq_ignore_ascii_case("localhost.edge-local")
    {
        "127.0.0.1"
    } else {
        trimmed_host
    };

    let host_part = if display_host.contains(':') && !display_host.starts_with('[') {
        format!("[{display_host}]")
    } else {
        display_host.to_string()
    };

    let omit_port = port <= 0 || (scheme == "http" && port == 80) || (scheme == "https" && port == 443);
    let url_part = if omit_port {
        format!("{scheme}://{host_part}")
    } else {
        format!("{scheme}://{host_part}:{port}")
    };

    let clean_device = device_name.trim();
    if clean_device.is_empty() {
        url_part
    } else {
        format!("{url_part}（{clean_device}）")
    }
}

/// Build the informative message shown inside the native HTTP authentication sheet.
pub(crate) fn build_auth_informative_text(
    protocol: Option<&str>,
    host: &str,
    port: i64,
    device_name: &str,
    realm: Option<&str>,
    previous_failure_count: isize,
) -> String {
    let target = format_auth_display_target(protocol, host, port, device_name);
    let mut lines = vec![format!("访问 {target} 需要登录。")];
    if let Some(r) = realm.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("认证域：{r}"));
    }
    if previous_failure_count > 0 {
        lines.push("用户名或密码不正确，请重新输入。".to_string());
    }
    lines.join("\n")
}

/// Normalized key identifying an HTTP authentication protection space so concurrent
/// subresource challenges for the same realm coalesce into a single prompt.
pub(crate) fn build_protection_key(
    protocol: Option<&str>,
    host: &str,
    port: i64,
    realm: Option<&str>,
    method: &str,
) -> String {
    let scheme = protocol
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http")
        .to_ascii_lowercase();
    let h = host.trim().to_ascii_lowercase();
    let r = realm.map(str::trim).unwrap_or("");
    format!("{scheme}://{h}:{port}|{r}|{method}")
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        build_auth_informative_text, build_protection_key, is_credential_auth_method_name,
    };
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, ProtocolObject};
    use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadOnly, Message};
    use objc2_app_kit::{
        NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSFont, NSModalResponse,
        NSSecureTextField, NSTextField, NSTextFieldBezelStyle, NSView,
    };
    use objc2_foundation::{
        MainThreadMarker, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
        NSURLAuthenticationChallenge, NSURLCredential, NSURLCredentialPersistence, NSURLRequest,
        NSURLSessionAuthChallengeDisposition, NSURL,
    };
    use objc2_web_kit::{
        WKDownload, WKNavigation, WKNavigationAction, WKNavigationActionPolicy,
        WKNavigationDelegate, WKNavigationResponse, WKNavigationResponsePolicy, WKWebView,
    };
    use std::cell::RefCell;
    use std::collections::{HashMap, VecDeque};

    type AuthCompletionBlock =
        DynBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>;

    thread_local! {
        /// Retains each sandboxed `devweb-page-*` navigation delegate on the macOS main thread
        /// because `WKWebView.navigationDelegate` is a weak ObjC reference.
        static DEVWEB_AUTH_DELEGATES: RefCell<HashMap<String, Retained<DevWebNavigationDelegate>>> =
            RefCell::new(HashMap::new());
    }

    /// Ensures every `WKWebView` authentication completion handler is invoked exactly once,
    /// even if the window closes or a challenge is dropped early.
    struct AuthCompletionGuard {
        block: Option<RcBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>>,
    }

    impl AuthCompletionGuard {
        fn new(
            block: RcBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>,
        ) -> Self {
            Self { block: Some(block) }
        }

        fn resolve_with_credential(mut self, cred: &NSURLCredential) {
            if let Some(block) = self.block.take() {
                let cred_ptr = cred as *const NSURLCredential as *mut NSURLCredential;
                block.call((NSURLSessionAuthChallengeDisposition::UseCredential, cred_ptr));
            }
        }

        fn resolve_default(mut self) {
            if let Some(block) = self.block.take() {
                block.call((
                    NSURLSessionAuthChallengeDisposition::PerformDefaultHandling,
                    std::ptr::null_mut(),
                ));
            }
        }
    }

    impl Drop for AuthCompletionGuard {
        fn drop(&mut self) {
            if let Some(block) = self.block.take() {
                block.call((
                    NSURLSessionAuthChallengeDisposition::CancelAuthenticationChallenge,
                    std::ptr::null_mut(),
                ));
            }
        }
    }

    struct PendingAuthChallenge {
        protection_key: String,
        protocol: Option<String>,
        host: String,
        port: i64,
        realm: Option<String>,
        previous_failure_count: isize,
        proposed_user: Option<String>,
        completion: AuthCompletionGuard,
    }

    #[derive(Default)]
    struct AuthQueueState {
        showing: bool,
        queue: VecDeque<PendingAuthChallenge>,
        last_username_by_key: HashMap<String, String>,
    }

    struct DevWebNavigationDelegateIvars {
        original: Option<Retained<ProtocolObject<dyn WKNavigationDelegate>>>,
        device_name: String,
        auth_state: RefCell<AuthQueueState>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = DevWebNavigationDelegateIvars]
        struct DevWebNavigationDelegate;

        unsafe impl NSObjectProtocol for DevWebNavigationDelegate {}

        unsafe impl WKNavigationDelegate for DevWebNavigationDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            unsafe fn decide_policy_for_navigation_action(
                &self,
                web_view: &WKWebView,
                navigation_action: &WKNavigationAction,
                decision_handler: &DynBlock<dyn Fn(WKNavigationActionPolicy)>,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:decidePolicyForNavigationAction:decisionHandler:)) {
                        orig.webView_decidePolicyForNavigationAction_decisionHandler(
                            web_view,
                            navigation_action,
                            decision_handler,
                        );
                        return;
                    }
                }
                decision_handler.call((WKNavigationActionPolicy::Allow,));
            }

            #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
            unsafe fn decide_policy_for_navigation_response(
                &self,
                web_view: &WKWebView,
                navigation_response: &WKNavigationResponse,
                decision_handler: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:decidePolicyForNavigationResponse:decisionHandler:)) {
                        orig.webView_decidePolicyForNavigationResponse_decisionHandler(
                            web_view,
                            navigation_response,
                            decision_handler,
                        );
                        return;
                    }
                }
                decision_handler.call((WKNavigationResponsePolicy::Allow,));
            }

            #[unsafe(method(webView:didCommitNavigation:))]
            unsafe fn did_commit_navigation(
                &self,
                web_view: &WKWebView,
                navigation: Option<&WKNavigation>,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:didCommitNavigation:)) {
                        orig.webView_didCommitNavigation(web_view, navigation);
                    }
                }
            }

            #[unsafe(method(webView:didFinishNavigation:))]
            unsafe fn did_finish_navigation(
                &self,
                web_view: &WKWebView,
                navigation: Option<&WKNavigation>,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:didFinishNavigation:)) {
                        orig.webView_didFinishNavigation(web_view, navigation);
                    }
                }
            }

            #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
            unsafe fn navigation_action_did_become_download(
                &self,
                web_view: &WKWebView,
                navigation_action: &WKNavigationAction,
                download: &WKDownload,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:navigationAction:didBecomeDownload:)) {
                        orig.webView_navigationAction_didBecomeDownload(
                            web_view,
                            navigation_action,
                            download,
                        );
                    }
                }
            }

            #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
            unsafe fn navigation_response_did_become_download(
                &self,
                web_view: &WKWebView,
                navigation_response: &WKNavigationResponse,
                download: &WKDownload,
            ) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webView:navigationResponse:didBecomeDownload:)) {
                        orig.webView_navigationResponse_didBecomeDownload(
                            web_view,
                            navigation_response,
                            download,
                        );
                    }
                }
            }

            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            unsafe fn web_content_process_did_terminate(&self, web_view: &WKWebView) {
                if let Some(orig) = &self.ivars().original {
                    if orig.respondsToSelector(sel!(webViewWebContentProcessDidTerminate:)) {
                        orig.webViewWebContentProcessDidTerminate(web_view);
                    }
                }
            }

            #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
            unsafe fn did_receive_authentication_challenge(
                &self,
                web_view: &WKWebView,
                challenge: &NSURLAuthenticationChallenge,
                completion_handler: &AuthCompletionBlock,
            ) {
                self.handle_auth_challenge(web_view, challenge, completion_handler);
            }
        }
    );

    impl DevWebNavigationDelegate {
        fn new(
            original: Option<Retained<ProtocolObject<dyn WKNavigationDelegate>>>,
            device_name: String,
            mtm: MainThreadMarker,
        ) -> Retained<Self> {
            let this = mtm
                .alloc::<DevWebNavigationDelegate>()
                .set_ivars(DevWebNavigationDelegateIvars {
                    original,
                    device_name,
                    auth_state: RefCell::new(AuthQueueState::default()),
                });
            unsafe { msg_send![super(this), init] }
        }

        fn handle_auth_challenge(
            &self,
            web_view: &WKWebView,
            challenge: &NSURLAuthenticationChallenge,
            completion_handler: &AuthCompletionBlock,
        ) {
            let space = challenge.protectionSpace();
            let method = space.authenticationMethod().to_string();

            // Only show an interactive username/password sheet for HTTP credential challenges
            // against origin servers (never interfere with TLS server-trust or client certs).
            if space.isProxy() || !is_credential_auth_method_name(&method) {
                completion_handler.call((
                    NSURLSessionAuthChallengeDisposition::PerformDefaultHandling,
                    std::ptr::null_mut(),
                ));
                return;
            }

            let block_ptr = completion_handler as *const AuthCompletionBlock as *mut AuthCompletionBlock;
            let Some(copied) = (unsafe { RcBlock::copy(block_ptr) }) else {
                completion_handler.call((
                    NSURLSessionAuthChallengeDisposition::PerformDefaultHandling,
                    std::ptr::null_mut(),
                ));
                return;
            };

            let protocol = space.protocol().map(|s| s.to_string());
            let host = space.host().to_string();
            let port = space.port() as i64;
            let realm = space.realm().map(|s| s.to_string());
            let previous_failure_count = challenge.previousFailureCount();
            let proposed_user = challenge
                .proposedCredential()
                .and_then(|c| c.user())
                .map(|u| u.to_string())
                .filter(|u| !u.is_empty());

            let protection_key = build_protection_key(
                protocol.as_deref(),
                &host,
                port,
                realm.as_deref(),
                &method,
            );

            let pending = PendingAuthChallenge {
                protection_key,
                protocol,
                host,
                port,
                realm,
                previous_failure_count,
                proposed_user,
                completion: AuthCompletionGuard::new(copied),
            };

            let to_present = {
                let mut state = self.ivars().auth_state.borrow_mut();
                if state.showing {
                    state.queue.push_back(pending);
                    None
                } else {
                    state.showing = true;
                    Some(pending)
                }
            };

            if let Some(item) = to_present {
                self.present_auth_sheet(web_view, item);
            }
        }

        fn present_auth_sheet(&self, web_view: &WKWebView, mut pending: PendingAuthChallenge) {
            let Some(mtm) = MainThreadMarker::new() else {
                pending.completion.resolve_default();
                return;
            };

            let Some(window) = web_view.window() else {
                pending.completion.resolve_default();
                let next = {
                    let mut state = self.ivars().auth_state.borrow_mut();
                    let next = state.queue.pop_front();
                    if next.is_none() {
                        state.showing = false;
                    }
                    next
                };
                if let Some(n) = next {
                    self.present_auth_sheet(web_view, n);
                }
                return;
            };

            let initial_user = pending.proposed_user.take().or_else(|| {
                self.ivars()
                    .auth_state
                    .borrow()
                    .last_username_by_key
                    .get(&pending.protection_key)
                    .cloned()
            });

            let informative = build_auth_informative_text(
                pending.protocol.as_deref(),
                &pending.host,
                pending.port,
                &self.ivars().device_name,
                pending.realm.as_deref(),
                pending.previous_failure_count,
            );

            let alert = NSAlert::new(mtm);
            alert.setAlertStyle(NSAlertStyle::Informational);
            alert.setMessageText(&NSString::from_str("需要身份验证"));
            alert.setInformativeText(&NSString::from_str(&informative));

            let _ok_btn = alert.addButtonWithTitle(&NSString::from_str("登录"));
            let cancel_btn = alert.addButtonWithTitle(&NSString::from_str("取消"));
            cancel_btn.setKeyEquivalent(&NSString::from_str("\u{1b}"));

            let container = NSView::initWithFrame(
                mtm.alloc(),
                NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(280.0, 62.0)),
            );

            let font = NSFont::systemFontOfSize(13.0);

            let username_field = NSTextField::initWithFrame(
                mtm.alloc(),
                NSRect::new(NSPoint::new(0.0, 34.0), NSSize::new(280.0, 24.0)),
            );
            username_field.setBezeled(true);
            username_field.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
            username_field.setEditable(true);
            username_field.setSelectable(true);
            username_field.setUsesSingleLineMode(true);
            username_field.setFont(Some(&font));
            username_field.setPlaceholderString(Some(&NSString::from_str("用户名")));
            if let Some(ref u) = initial_user {
                username_field.setStringValue(&NSString::from_str(u));
            }

            let password_field = NSSecureTextField::initWithFrame(
                mtm.alloc(),
                NSRect::new(NSPoint::new(0.0, 2.0), NSSize::new(280.0, 24.0)),
            );
            password_field.setBezeled(true);
            password_field.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
            password_field.setEditable(true);
            password_field.setSelectable(true);
            password_field.setUsesSingleLineMode(true);
            password_field.setFont(Some(&font));
            password_field.setPlaceholderString(Some(&NSString::from_str("密码")));

            container.addSubview(&username_field);
            container.addSubview(&password_field);
            unsafe {
                username_field.setNextKeyView(Some(&password_field));
            }

            alert.setAccessoryView(Some(&container));
            alert.layout();

            let alert_win = alert.window();
            if initial_user.as_deref().is_some_and(|u| !u.is_empty()) {
                alert_win.setInitialFirstResponder(Some(&password_field));
            } else {
                alert_win.setInitialFirstResponder(Some(&username_field));
            }

            let delegate_ref = self.retain();
            let web_view_ref = web_view.retain();
            let pending_cell = RefCell::new(Some(pending));

            let sheet_handler = RcBlock::new(move |response: NSModalResponse| {
                let Some(current) = pending_cell.borrow_mut().take() else {
                    return;
                };
                let key = current.protection_key.clone();

                if response == NSAlertFirstButtonReturn {
                    let user_ns = username_field.stringValue();
                    let pass_ns = password_field.stringValue();
                    let user_str = user_ns.to_string();

                    let cred = NSURLCredential::credentialWithUser_password_persistence(
                        &user_ns,
                        &pass_ns,
                        NSURLCredentialPersistence::ForSession,
                    );
                    current.completion.resolve_with_credential(&cred);

                    let (coalesced, next) = {
                        let mut state = delegate_ref.ivars().auth_state.borrow_mut();
                        if !user_str.is_empty() {
                            state.last_username_by_key.insert(key.clone(), user_str);
                        }
                        let mut same = Vec::new();
                        let mut remaining = VecDeque::new();
                        while let Some(item) = state.queue.pop_front() {
                            if item.protection_key == key && item.previous_failure_count == 0 {
                                same.push(item);
                            } else {
                                remaining.push_back(item);
                            }
                        }
                        state.queue = remaining;
                        let next = state.queue.pop_front();
                        if next.is_none() {
                            state.showing = false;
                        }
                        (same, next)
                    };

                    for item in coalesced {
                        item.completion.resolve_with_credential(&cred);
                    }
                    drop(cred);

                    if let Some(n) = next {
                        delegate_ref.present_auth_sheet(&web_view_ref, n);
                    }
                } else {
                    current.completion.resolve_default();

                    let (coalesced, next) = {
                        let mut state = delegate_ref.ivars().auth_state.borrow_mut();
                        let mut same = Vec::new();
                        let mut remaining = VecDeque::new();
                        while let Some(item) = state.queue.pop_front() {
                            if item.protection_key == key {
                                same.push(item);
                            } else {
                                remaining.push_back(item);
                            }
                        }
                        state.queue = remaining;
                        let next = state.queue.pop_front();
                        if next.is_none() {
                            state.showing = false;
                        }
                        (same, next)
                    };

                    for item in coalesced {
                        item.completion.resolve_default();
                    }

                    if let Some(n) = next {
                        delegate_ref.present_auth_sheet(&web_view_ref, n);
                    }
                }
            });

            alert.beginSheetModalForWindow_completionHandler(&window, Some(&sheet_handler));
        }
    }

    /// Install our `WKNavigationDelegate` wrapper on a sandboxed `devweb-page-*` webview
    /// so HTTP Basic / Digest / NTLM challenges present a native macOS login sheet,
    /// then start loading `target_url` after the delegate is attached (eliminating any
    /// startup race on fast localhost/LAN 401 responses).
    pub(crate) fn attach_devweb_auth_delegate(
        page_wv: &tauri::Webview,
        page_label: String,
        device_name: String,
        target_url: tauri::Url,
    ) {
        let fallback_url = target_url.clone();
        let res = page_wv.with_webview(move |wv| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let ptr = wv.inner();
            if ptr.is_null() {
                return;
            }
            unsafe {
                let wk_webview = &*(ptr as *const WKWebView);
                let original = wk_webview.navigationDelegate();
                let delegate = DevWebNavigationDelegate::new(original, device_name, mtm);
                let proto = ProtocolObject::from_ref(&*delegate);
                wk_webview.setNavigationDelegate(Some(proto));

                DEVWEB_AUTH_DELEGATES.with(|map| {
                    map.borrow_mut().insert(page_label, delegate);
                });

                wk_webview.stopLoading();
                if let Some(ns_url) = NSURL::URLWithString(&NSString::from_str(target_url.as_str()))
                {
                    let req = NSURLRequest::requestWithURL(&ns_url);
                    let _ = wk_webview.loadRequest(&req);
                }
            }
        });

        if let Err(err) = res {
            tracing::warn!("Failed to attach macOS devweb auth delegate: {err}");
            let _ = page_wv.navigate(fallback_url);
        }
    }

    /// Release the retained `DevWebNavigationDelegate` when its `devweb` window is destroyed.
    pub(crate) fn detach_devweb_auth_delegate(page_label: &str) {
        DEVWEB_AUTH_DELEGATES.with(|map| {
            map.borrow_mut().remove(page_label);
        });
    }
}

#[cfg(target_os = "macos")]
pub(crate) use macos::{attach_devweb_auth_delegate, detach_devweb_auth_delegate};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_http_credential_auth_methods_only() {
        assert!(is_credential_auth_method_name(
            "NSURLAuthenticationMethodHTTPBasic"
        ));
        assert!(is_credential_auth_method_name(
            "NSURLAuthenticationMethodHTTPDigest"
        ));
        assert!(is_credential_auth_method_name(
            "NSURLAuthenticationMethodNTLM"
        ));
        assert!(is_credential_auth_method_name(
            "NSURLAuthenticationMethodNegotiate"
        ));
        assert!(is_credential_auth_method_name(
            "NSURLAuthenticationMethodDefault"
        ));
        assert!(!is_credential_auth_method_name(
            "NSURLAuthenticationMethodServerTrust"
        ));
        assert!(!is_credential_auth_method_name(
            "NSURLAuthenticationMethodClientCertificate"
        ));
    }

    #[test]
    fn formats_display_target_for_virtual_loopback_and_lan_hosts() {
        assert_eq!(
            format_auth_display_target(Some("http"), "device.edge-local", 8083, "Robot-01"),
            "http://127.0.0.1:8083（Robot-01）"
        );
        assert_eq!(
            format_auth_display_target(Some("https"), "192.168.1.64", 443, "Cam-01"),
            "https://192.168.1.64（Cam-01）"
        );
        assert_eq!(
            format_auth_display_target(Some("http"), "192.168.1.64", 80, ""),
            "http://192.168.1.64"
        );
    }

    #[test]
    fn builds_informative_text_with_realm_and_retry_hint() {
        let first = build_auth_informative_text(
            Some("http"),
            "device.edge-local",
            8083,
            "Robot-01",
            Some("Vision Console"),
            0,
        );
        assert_eq!(
            first,
            "访问 http://127.0.0.1:8083（Robot-01） 需要登录。\n认证域：Vision Console"
        );

        let retry = build_auth_informative_text(
            Some("http"),
            "device.edge-local",
            8083,
            "Robot-01",
            None,
            1,
        );
        assert_eq!(
            retry,
            "访问 http://127.0.0.1:8083（Robot-01） 需要登录。\n用户名或密码不正确，请重新输入。"
        );
    }

    #[test]
    fn builds_stable_protection_key() {
        let a = build_protection_key(
            Some("HTTP"),
            "Device.Edge-Local",
            8083,
            Some("Vision"),
            "NSURLAuthenticationMethodHTTPBasic",
        );
        let b = build_protection_key(
            Some("http"),
            "device.edge-local",
            8083,
            Some("Vision"),
            "NSURLAuthenticationMethodHTTPBasic",
        );
        assert_eq!(a, b);
    }
}
