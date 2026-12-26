//! Custom URL scheme (`hsocial://`) intake, deduplication, and secret-free handoff.
//!
//! Security boundary:
//! - Does NOT use runtime `tauri-plugin-deep-link` event broadcasting (`deep-link://new-url`),
//!   so raw URLs containing plaintext API keys are NEVER emitted to any WebView (`main` or `island`)
//!   and NEVER retained in a long-lived plugin `current` buffer.
//! - macOS receives URLs natively via `RunEvent::Opened`; Windows/Linux receive cold-start URLs
//!   via `std::env::args()` and warm-start URLs via `tauri-plugin-single-instance`.
//! - Rust passes each raw URL directly to the local Node bridge (`providers.stageDeepLink`) over
//!   private stdio IPC, drops the raw URL immediately, and queues/emits ONLY the redacted preview
//!   with explicit frontend ACK so reloads or race conditions never drop notifications.
//! - Build-time bundle registration (`Info.plist`, NSIS/WiX, `.desktop`) still comes from
//!   `plugins.deep-link.desktop.schemes = ["hsocial"]` in `tauri.conf.json`.

use crate::bridge::BridgeClient;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_DEEPLINK_BYTES: usize = 32_768;
const MAX_QUEUED_NOTICES: usize = 16;
const MAX_PRE_BRIDGE_URLS: usize = 8;
const MAX_BATCH_URLS: usize = 8;
const DEDUP_WINDOW: Duration = Duration::from_secs(3);
const MAX_DEDUP_ENTRIES: usize = 32;
pub const DEEPLINK_EVENT: &str = "hsocial:deeplink";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntakeOutcome {
    Accepted,
    QueuedPreBridge,
    Duplicate,
    Ignored,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeepLinkNotice {
    Preview { id: u64, preview: Value },
    Error { id: u64, message: String },
}

impl DeepLinkNotice {
    fn id(&self) -> u64 {
        match self {
            DeepLinkNotice::Preview { id, .. } | DeepLinkNotice::Error { id, .. } => *id,
        }
    }
}

#[derive(Default)]
struct QueueInner {
    frontend_ready: bool,
    pending: VecDeque<DeepLinkNotice>,
    raw_pre_bridge: VecDeque<String>,
    recent: VecDeque<([u8; 32], Instant)>,
}

#[derive(Default)]
pub struct DeepLinkQueue {
    inner: Mutex<QueueInner>,
    seq: AtomicU64,
    notice_seq: AtomicU64,
}

impl DeepLinkQueue {
    fn next_req_id(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("deeplink-{n}")
    }

    fn next_notice_id(&self) -> u64 {
        self.notice_seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Claims a canonicalized URL fingerprint within DEDUP_WINDOW.
    fn claim_at(&self, canonical_url: &str, now: Instant) -> Option<[u8; 32]> {
        let digest: [u8; 32] = Sha256::digest(canonical_url.as_bytes()).into();
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        while guard
            .recent
            .front()
            .is_some_and(|(_, at)| now.duration_since(*at) > DEDUP_WINDOW)
        {
            guard.recent.pop_front();
        }
        if guard.recent.iter().any(|(h, _)| h == &digest) {
            return None;
        }
        if guard.recent.len() >= MAX_DEDUP_ENTRIES {
            guard.recent.pop_front();
        }
        guard.recent.push_back((digest, now));
        Some(digest)
    }

    fn release_claim(&self, digest: [u8; 32]) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.recent.retain(|(h, _)| h != &digest);
        }
    }

    fn enqueue_pre_bridge(&self, url: String) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.raw_pre_bridge.len() >= MAX_PRE_BRIDGE_URLS {
                guard.raw_pre_bridge.pop_front();
            }
            guard.raw_pre_bridge.push_back(url);
        }
    }

    fn take_pre_bridge(&self) -> Vec<String> {
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        guard.raw_pre_bridge.drain(..).collect()
    }

    fn push_and_maybe_emit(&self, app: &AppHandle, notice: DeepLinkNotice) {
        let should_emit = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if guard.pending.len() >= MAX_QUEUED_NOTICES {
                guard.pending.pop_front();
            }
            guard.pending.push_back(notice.clone());
            guard.frontend_ready
        };
        if should_emit {
            let _ = app.emit_to("main", DEEPLINK_EVENT, &notice);
        }
    }

    /// Returns all unacknowledged notices and marks frontend ready. Notices stay queued until ACKed.
    fn drain_unacked(&self) -> Vec<DeepLinkNotice> {
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        guard.frontend_ready = true;
        guard.pending.iter().cloned().collect()
    }

    fn ack(&self, id: u64) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let before = guard.pending.len();
        guard.pending.retain(|n| n.id() != id);
        guard.pending.len() < before
    }
}

/// Checks whether a string looks like an `hsocial://` deep link without logging secrets.
pub fn is_hsocial_deeplink(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEPLINK_BYTES || trimmed.contains('\0') {
        return false;
    }
    trimmed
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("hsocial://"))
}

/// Canonicalizes an `hsocial://` URL for consistent deduplication across OS entry points.
pub fn canonicalize_for_dedup(raw: &str) -> String {
    let trimmed = raw.trim();
    match url::Url::parse(trimmed) {
        Ok(mut u) => {
            if let Some(host) = u.host_str().map(|h| h.to_ascii_lowercase()) {
                let _ = u.set_host(Some(&host));
            }
            u.as_str().to_string()
        }
        Err(_) => trimmed.to_string(),
    }
}

/// Fixed route label for logs. NEVER emits user-controlled host, path, query, or credentials.
pub fn sanitize_url_for_log(raw: &str) -> &'static str {
    let Ok(u) = url::Url::parse(raw.trim()) else {
        return "hsocial://<invalid-route>";
    };
    if !u.scheme().eq_ignore_ascii_case("hsocial") {
        return "hsocial://<invalid-route>";
    }
    let host = u.host_str().unwrap_or("");
    let path = u.path().trim_end_matches('/');
    if host.eq_ignore_ascii_case("v1") && path == "/import" {
        "hsocial://v1/import"
    } else if host.eq_ignore_ascii_case("import") && path.is_empty() {
        "hsocial://import"
    } else {
        "hsocial://<invalid-route>"
    }
}

/// Brings the main workbench window to the foreground (never activating the Dynamic Island HUD).
pub fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Accepts an incoming OS deep link URL, stages it via the local Node bridge, and
/// delivers ONLY the redacted preview to the UI.
pub fn handle_incoming_url(app: &AppHandle, raw_url: &str) -> IntakeOutcome {
    let trimmed = raw_url.trim();
    if !is_hsocial_deeplink(trimmed) {
        return IntakeOutcome::Ignored;
    }
    let Some(queue) = app.try_state::<DeepLinkQueue>() else {
        return IntakeOutcome::Ignored;
    };

    // If BridgeClient has not been managed yet during early boot, buffer until flush_pre_bridge_urls.
    if app.try_state::<BridgeClient>().is_none() {
        queue.enqueue_pre_bridge(trimmed.to_string());
        return IntakeOutcome::QueuedPreBridge;
    }

    let canonical = canonicalize_for_dedup(trimmed);
    let Some(digest) = queue.claim_at(&canonical, Instant::now()) else {
        focus_main_window(app);
        return IntakeOutcome::Duplicate;
    };

    let safe_label = sanitize_url_for_log(trimmed);
    let req_id = queue.next_req_id();
    let notice_id = queue.next_notice_id();
    let owned_url = trimmed.to_string();
    let app_handle = app.clone();
    focus_main_window(app);

    tauri::async_runtime::spawn(async move {
        let Some(bridge) = app_handle.try_state::<BridgeClient>() else {
            if let Some(q) = app_handle.try_state::<DeepLinkQueue>() {
                q.release_claim(digest);
            }
            return;
        };
        let result = bridge
            .call(
                req_id,
                "providers.stageDeepLink",
                json!({ "url": owned_url, "allowCompatSchemes": false }),
            )
            .await;
        // Drop owned_url before queuing/emitting notices.
        let notice = match result {
            Ok(preview) => DeepLinkNotice::Preview {
                id: notice_id,
                preview,
            },
            Err(err) => {
                let code = err.get("code").and_then(|v| v.as_str()).unwrap_or("");
                if matches!(code, "BRIDGE_EXITED" | "BRIDGE_CLOSED" | "BRIDGE_NOT_FOUND") {
                    if let Some(q) = app_handle.try_state::<DeepLinkQueue>() {
                        q.release_claim(digest);
                    }
                }
                let message = err
                    .get("message")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("导入链接格式无效或不受支持")
                    .to_string();
                eprintln!("[hsocial-tauri] deep link rejected ({safe_label})");
                DeepLinkNotice::Error {
                    id: notice_id,
                    message,
                }
            }
        };
        if let Some(q) = app_handle.try_state::<DeepLinkQueue>() {
            q.push_and_maybe_emit(&app_handle, notice);
        }
        focus_main_window(&app_handle);
    });

    IntakeOutcome::Accepted
}

/// Processes all valid `hsocial://` URLs in a batch (capped at MAX_BATCH_URLS accepted items).
/// Returns true if at least one `hsocial://` URL (accepted, queued, or duplicate) was seen.
pub fn handle_incoming_batch<'a, I, S>(app: &AppHandle, urls: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str> + 'a,
{
    let mut saw_deeplink = false;
    let mut accepted = 0usize;
    for raw in urls {
        if accepted >= MAX_BATCH_URLS {
            break;
        }
        match handle_incoming_url(app, raw.as_ref()) {
            IntakeOutcome::Accepted | IntakeOutcome::QueuedPreBridge => {
                saw_deeplink = true;
                accepted += 1;
            }
            IntakeOutcome::Duplicate => {
                saw_deeplink = true;
            }
            IntakeOutcome::Ignored => {}
        }
    }
    saw_deeplink
}

/// Dispatches any early-boot URLs captured before `BridgeClient` was registered.
pub fn flush_pre_bridge_urls(app: &AppHandle) {
    let urls = match app.try_state::<DeepLinkQueue>() {
        Some(q) => q.take_pre_bridge(),
        None => return,
    };
    if !urls.is_empty() {
        handle_incoming_batch(app, urls);
    }
}

/// Best-effort OS handler registration where bundles alone don't register it
/// (Linux AppImage / unpackaged binary and Windows dev debug builds). Never overwrites
/// an existing user-customized `.desktop` handler on Linux.
pub fn register_scheme_if_needed(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        if let Err(err) = register_linux_scheme(app) {
            eprintln!("[hsocial-tauri] linux hsocial:// scheme registration skipped: {err}");
        }
    }
    #[cfg(all(debug_assertions, target_os = "windows"))]
    {
        let _ = app;
        if let Err(err) = register_windows_debug_scheme() {
            eprintln!("[hsocial-tauri] windows debug hsocial:// registration skipped: {err}");
        }
    }
    #[cfg(not(any(target_os = "linux", all(debug_assertions, target_os = "windows"))))]
    {
        let _ = app;
    }
}

#[cfg(target_os = "linux")]
fn register_linux_scheme(app: &AppHandle) -> Result<(), String> {
    use std::process::Command;

    let apps_dir = app
        .path()
        .data_dir()
        .map_err(|e| e.to_string())?
        .join("applications");
    let file_name = "hsocial-handler.desktop";
    let target = apps_dir.join(file_name);
    if target.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(&apps_dir).map_err(|e| e.to_string())?;
    let exe = std::env::var_os("APPIMAGE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::env::current_exe().unwrap_or_default());
    let exe_str = exe.to_string_lossy();
    if exe_str.is_empty() {
        return Err("missing executable path".to_string());
    }
    let content = format!(
        "[Desktop Entry]\nType=Application\nName=hsocial\nExec=\"{exe_str}\" %u\nTerminal=false\nNoDisplay=true\nMimeType=x-scheme-handler/hsocial;\n"
    );
    std::fs::write(&target, content).map_err(|e| e.to_string())?;
    let _ = Command::new("update-desktop-database").arg(&apps_dir).status();
    let _ = Command::new("xdg-mime")
        .args(["default", file_name, "x-scheme-handler/hsocial"])
        .status();
    Ok(())
}

#[cfg(all(debug_assertions, target_os = "windows"))]
fn register_windows_debug_scheme() -> Result<(), String> {
    use std::process::Command;

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_str = exe.to_string_lossy();
    let base = r"HKCU\Software\Classes\hsocial";
    let cmd_val = format!("\"{exe_str}\" \"%1\"");
    let _ = Command::new("reg")
        .args(["add", base, "/ve", "/d", "URL:hsocial protocol", "/f"])
        .status();
    let _ = Command::new("reg")
        .args(["add", base, "/v", "URL Protocol", "/d", "", "/f"])
        .status();
    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Classes\hsocial\shell\open\command",
            "/ve",
            "/d",
            &cmd_val,
            "/f",
        ])
        .status();
    Ok(())
}

#[tauri::command]
pub fn drain_pending_deeplinks(queue: State<'_, DeepLinkQueue>) -> Vec<DeepLinkNotice> {
    queue.drain_unacked()
}

#[tauri::command]
pub fn ack_deeplink_notice(id: u64, queue: State<'_, DeepLinkQueue>) -> bool {
    queue.ack(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_only_hsocial_scheme_and_uses_fixed_log_labels() {
        assert!(is_hsocial_deeplink(
            "hsocial://v1/import?resource=provider&app=claude&apiKey=sk-secret"
        ));
        assert!(is_hsocial_deeplink("HSOCIAL://import?app=codex&apiKey=sk-1"));
        assert!(!is_hsocial_deeplink("ccswitch://v1/import?app=claude"));
        assert!(!is_hsocial_deeplink("https://example.com"));
        assert!(!is_hsocial_deeplink("hsocial://v1/import?a=1\0b=2"));

        assert_eq!(
            sanitize_url_for_log(
                "hsocial://v1/import?resource=provider&app=claude&apiKey=sk-super-secret"
            ),
            "hsocial://v1/import"
        );
        assert_eq!(
            sanitize_url_for_log("hsocial://import?app=codex&apiKey=sk-super-secret"),
            "hsocial://import"
        );
        // Unknown path containing sensitive tokens MUST collapse to fixed label
        assert_eq!(
            sanitize_url_for_log("hsocial://secret-host/sk-super-secret-path"),
            "hsocial://<invalid-route>"
        );
    }

    #[test]
    fn deduplicates_canonical_urls_within_window_and_allows_after_expiry() {
        let q = DeepLinkQueue::default();
        let t0 = Instant::now();
        let c1 = canonicalize_for_dedup("HSOCIAL://V1/import?resource=provider&app=codex&apiKey=sk-abc");
        let c2 = canonicalize_for_dedup("hsocial://v1/import?resource=provider&app=codex&apiKey=sk-abc");
        assert_eq!(c1, c2);

        let d1 = q.claim_at(&c1, t0);
        assert!(d1.is_some());
        assert!(q.claim_at(&c2, t0 + Duration::from_secs(1)).is_none());
        // After DEDUP_WINDOW expires, same URL is accepted again
        assert!(q.claim_at(&c2, t0 + Duration::from_secs(4)).is_some());

        // Releasing claim allows immediate retry
        let c3 = canonicalize_for_dedup("hsocial://v1/import?app=codex&apiKey=sk-retry");
        let d3 = q.claim_at(&c3, t0 + Duration::from_secs(4)).unwrap();
        q.release_claim(d3);
        assert!(q.claim_at(&c3, t0 + Duration::from_secs(4)).is_some());
    }

    #[test]
    fn unacked_notices_survive_reload_until_explicitly_acked() {
        let q = DeepLinkQueue::default();
        {
            let mut g = q.inner.lock().unwrap();
            g.pending.push_back(DeepLinkNotice::Error {
                id: 1,
                message: "bad".into(),
            });
            g.pending.push_back(DeepLinkNotice::Error {
                id: 2,
                message: "bad2".into(),
            });
        }
        // First drain returns both and keeps them until ACKed (survives WebView reload)
        assert_eq!(q.drain_unacked().len(), 2);
        assert_eq!(q.drain_unacked().len(), 2);

        assert!(q.ack(1));
        assert!(!q.ack(1));
        let remaining = q.drain_unacked();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id(), 2);

        assert!(q.ack(2));
        assert!(q.drain_unacked().is_empty());
    }

    #[test]
    fn pre_bridge_queue_caps_and_drains_fifo() {
        let q = DeepLinkQueue::default();
        for i in 0..(MAX_PRE_BRIDGE_URLS + 3) {
            q.enqueue_pre_bridge(format!("hsocial://v1/import?n={i}"));
        }
        let taken = q.take_pre_bridge();
        assert_eq!(taken.len(), MAX_PRE_BRIDGE_URLS);
        assert_eq!(taken[0], "hsocial://v1/import?n=3");
        assert!(q.take_pre_bridge().is_empty());
    }
}
