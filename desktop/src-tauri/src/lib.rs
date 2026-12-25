mod bridge;
mod downloads;
mod image_proxy;
mod island;

use bridge::BridgeClient;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use tauri::window::Color;
use tauri::{Manager, RunEvent, State};

#[derive(Deserialize)]
struct PickPathOptions {
    mode: Option<String>,
    title: Option<String>,
    multiple: Option<bool>,
}

#[tauri::command]
async fn bridge_rpc(
    method: String,
    params: Option<Value>,
    request_id: String,
    state: State<'_, BridgeClient>,
) -> Result<Value, Value> {
    state
        .call(
            request_id,
            &method,
            params.unwrap_or_else(|| serde_json::json!({})),
        )
        .await
}

#[tauri::command]
async fn bridge_cancel(request_id: String, state: State<'_, BridgeClient>) -> Result<(), String> {
    state.cancel(request_id).await;
    Ok(())
}

#[tauri::command]
async fn open_external(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    let status = tokio::process::Command::new("open")
        .arg(trimmed)
        .status()
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    let status = tokio::process::Command::new("xdg-open")
        .arg(trimmed)
        .status()
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let status = tokio::process::Command::new("cmd")
        .args(["/C", "start", "", trimmed])
        .status()
        .await
        .map_err(|e| e.to_string())?;

    Ok(status.success())
}

#[tauri::command]
async fn pick_path(options: Option<PickPathOptions>) -> Result<Option<Value>, String> {
    let opts = options.unwrap_or(PickPathOptions {
        mode: None,
        title: None,
        multiple: None,
    });
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Some(title) = opts.title {
        dialog = dialog.set_title(&title);
    }

    let is_dir = opts.mode.as_deref() == Some("directory");
    let multiple = opts.multiple.unwrap_or(false);

    if is_dir {
        if multiple {
            let picked = dialog.pick_folders().await;
            Ok(picked.map(|list| {
                Value::Array(
                    list.into_iter()
                        .map(|h| Value::String(h.path().to_string_lossy().into_owned()))
                        .collect(),
                )
            }))
        } else {
            let picked = dialog.pick_folder().await;
            Ok(picked.map(|h| Value::String(h.path().to_string_lossy().into_owned())))
        }
    } else if multiple {
        let picked = dialog.pick_files().await;
        Ok(picked.map(|list| {
            Value::Array(
                list.into_iter()
                    .map(|h| Value::String(h.path().to_string_lossy().into_owned()))
                    .collect(),
            )
        }))
    } else {
        let picked = dialog.pick_file().await;
        Ok(picked.map(|h| Value::String(h.path().to_string_lossy().into_owned())))
    }
}

#[tauri::command]
async fn save_text_file(default_name: String, content: String) -> Result<Option<String>, String> {
    let safe_name = if default_name.trim().is_empty() {
        "hsocial-export.csv".to_string()
    } else {
        default_name.trim().to_string()
    };
    let picked = rfd::AsyncFileDialog::new()
        .set_title("导出采集数据")
        .set_file_name(&safe_name)
        .save_file()
        .await;
    match picked {
        Some(handle) => {
            let path = handle.path().to_path_buf();
            std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
            Ok(Some(path.to_string_lossy().into_owned()))
        }
        None => Ok(None),
    }
}

#[derive(Serialize)]
struct DesktopChromePortAuthResult {
    authorized: bool,
    cancelled: bool,
    dir: Option<String>,
    content: Option<String>,
    remote_debugging_missing: bool,
}

fn default_chrome_user_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        let candidates = [
            home.join("Library/Application Support/Google/Chrome"),
            home.join("Library/Application Support/Google/Chrome Canary"),
            home.join("Library/Application Support/Chromium"),
            home.join("Library/Application Support/Microsoft Edge"),
        ];
        for c in &candidates {
            if c.exists() {
                return Some(c.clone());
            }
        }
        return Some(candidates[0].clone());
    }
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
        return Some(base.join("Google\\Chrome\\User Data"));
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        return Some(home.join(".config/google-chrome"));
    }
}

fn try_read_devtools_port_in_dir(dir: &std::path::Path) -> Option<(PathBuf, String)> {
    let direct = dir.join("DevToolsActivePort");
    if let Ok(text) = std::fs::read_to_string(&direct) {
        if !text.trim().is_empty() {
            return Some((dir.to_path_buf(), text));
        }
    }
    let nested = dir.join("Chrome").join("DevToolsActivePort");
    if let Ok(text) = std::fs::read_to_string(&nested) {
        if !text.trim().is_empty() {
            return Some((dir.join("Chrome"), text));
        }
    }
    None
}

#[derive(Serialize)]
struct LocalPickedPreviewFile {
    name: String,
    path: String,
    ext: String,
    size: u64,
    base64: String,
}

#[tauri::command]
async fn try_read_desktop_chrome_port_silent() -> Option<(String, String)> {
    let default_dir = default_chrome_user_data_dir()?;
    let (found_dir, content) = try_read_devtools_port_in_dir(&default_dir)?;
    Some((found_dir.to_string_lossy().into_owned(), content))
}

static AUTHORIZED_PREVIEW_FILES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>>,
> = std::sync::OnceLock::new();

fn authorized_preview_set(
) -> &'static std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>> {
    AUTHORIZED_PREVIEW_FILES.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

fn read_preview_file_bytes_to_dto(
    path: &std::path::Path,
) -> Result<LocalPickedPreviewFile, String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("不支持读取符号链接或非常规文件".to_string());
    }
    if meta.len() > 10 * 1024 * 1024 {
        return Err("所选文件超过 10 MB 内联预览上限".to_string());
    }
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(10 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 != meta.len() {
        return Err("文档在读取时已变更，请重新选择".to_string());
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".to_string());
    let ext = path
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy().to_lowercase()))
        .unwrap_or_default();

    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut b64 = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        b64.push(TABLE[((n >> 18) & 63) as usize] as char);
        b64.push(TABLE[((n >> 12) & 63) as usize] as char);
        b64.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        b64.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }

    Ok(LocalPickedPreviewFile {
        name,
        path: path.to_string_lossy().into_owned(),
        ext,
        size: meta.len(),
        base64: b64,
    })
}

#[tauri::command]
async fn pick_and_read_preview_file() -> Result<Option<LocalPickedPreviewFile>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title(
            "选择要在右侧栏预览的文档（HTML / Word .docx / PDF / Excel .xlsx / CSV / Markdown）",
        )
        .add_filter(
            "可预览文档",
            &[
                "html", "htm", "docx", "pdf", "xlsx", "csv", "tsv", "md", "markdown", "json",
                "svg", "png", "jpg", "jpeg", "webp", "gif", "txt", "xml", "yaml", "yml",
            ],
        )
        .pick_file()
        .await;
    let Some(handle) = picked else {
        return Ok(None);
    };
    let canonical =
        std::fs::canonicalize(handle.path()).unwrap_or_else(|_| handle.path().to_path_buf());
    let dto = read_preview_file_bytes_to_dto(&canonical)?;
    if let Ok(mut guard) = authorized_preview_set().lock() {
        guard.insert(canonical);
    }
    Ok(Some(dto))
}

#[tauri::command]
async fn reload_authorized_preview_file(path: String) -> Result<LocalPickedPreviewFile, String> {
    let canonical = std::fs::canonicalize(&path).map_err(|e| format!("无法访问本地文档：{e}"))?;
    let allowed = authorized_preview_set()
        .lock()
        .map(|g| g.contains(&canonical))
        .unwrap_or(false);
    if !allowed {
        return Err(
            "该本地文件路径尚未获得当前会话读取授权，请重新点击「打开本地文档…」选择".to_string(),
        );
    }
    read_preview_file_bytes_to_dto(&canonical)
}

#[tauri::command]
async fn authorize_desktop_chrome() -> Result<DesktopChromePortAuthResult, String> {
    let default_dir = default_chrome_user_data_dir();
    if let Some(ref d) = default_dir {
        if let Some((found_dir, content)) = try_read_devtools_port_in_dir(d) {
            return Ok(DesktopChromePortAuthResult {
                authorized: true,
                cancelled: false,
                dir: Some(found_dir.to_string_lossy().into_owned()),
                content: Some(content),
                remote_debugging_missing: false,
            });
        }
    }

    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("直接点击右下角「打开」授权 hsocial 直连当前真实 Google Chrome");
    if let Some(ref d) = default_dir {
        if d.exists() {
            dialog = dialog.set_directory(d);
        } else if let Some(parent) = d.parent() {
            if parent.exists() {
                dialog = dialog.set_directory(parent);
            }
        }
    }

    let picked = dialog.pick_folder().await;
    match picked {
        Some(handle) => {
            let folder = handle.path().to_path_buf();
            if let Some((found_dir, content)) = try_read_devtools_port_in_dir(&folder) {
                Ok(DesktopChromePortAuthResult {
                    authorized: true,
                    cancelled: false,
                    dir: Some(found_dir.to_string_lossy().into_owned()),
                    content: Some(content),
                    remote_debugging_missing: false,
                })
            } else {
                Ok(DesktopChromePortAuthResult {
                    authorized: true,
                    cancelled: false,
                    dir: Some(folder.to_string_lossy().into_owned()),
                    content: None,
                    remote_debugging_missing: true,
                })
            }
        }
        None => Ok(DesktopChromePortAuthResult {
            authorized: false,
            cancelled: true,
            dir: None,
            content: None,
            remote_debugging_missing: false,
        }),
    }
}

#[tauri::command]
async fn open_macos_files_and_folders() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")
            .status()
            .await
            .map_err(|e| e.to_string())?;
        Ok(status.success())
    }
    #[cfg(not(target_os = "macos"))]
    Ok(false)
}

#[tauri::command]
async fn open_macos_full_disk_access() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
            .status()
            .await
            .map_err(|e| e.to_string())?;
        return Ok(status.success());
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[tauri::command]
async fn open_macos_accessibility() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
            .status()
            .await
            .map_err(|e| e.to_string())?;
        return Ok(status.success());
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[tauri::command]
async fn open_macos_screen_recording() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .status()
            .await
            .map_err(|e| e.to_string())?;
        return Ok(status.success());
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[tauri::command]
async fn reveal_app_in_finder() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let default_app = PathBuf::from("/Applications/hsocial.app");
        let target = if default_app.exists() {
            default_app
        } else if let Ok(exe) = std::env::current_exe() {
            let mut cur = exe.as_path();
            let mut found = None;
            while let Some(parent) = cur.parent() {
                if parent.extension().and_then(|s| s.to_str()) == Some("app") {
                    found = Some(parent.to_path_buf());
                    break;
                }
                cur = parent;
            }
            found.unwrap_or(exe)
        } else {
            default_app
        };
        let status = tokio::process::Command::new("open")
            .arg("-R")
            .arg(&target)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        return Ok(status.success());
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[tauri::command]
async fn set_theme_bg(theme: String, window: tauri::WebviewWindow) -> Result<(), String> {
    let color = if theme == "dark" {
        Color(0x0e, 0x0e, 0x10, 0xff)
    } else {
        Color(0xf8, 0xf8, 0xf8, 0xff)
    };
    window
        .set_background_color(Some(color))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_platform() -> String {
    #[cfg(target_os = "macos")]
    {
        "darwin".to_string()
    }
    #[cfg(target_os = "windows")]
    {
        "win32".to_string()
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        std::env::consts::OS.to_string()
    }
}

fn unix_secs_to_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let h = rem / 3_600;
    let m = (rem % 3_600) / 60;
    let s = rem % 60;
    // Howard Hinnant's civil-from-days algorithm (UTC, zero external dependencies).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mo <= 2 { y + 1 } else { y };
    format!("{yr:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

pub(crate) fn record_native_crash(kind: &str, title: &str, detail: &str) {
    use std::io::Write;
    let home_os = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    let hsocial_dir = if let Some(explicit) = std::env::var_os("HSOCIAL_HOME") {
        PathBuf::from(explicit)
    } else if let Some(ref h) = home_os {
        PathBuf::from(h).join(".hsocial")
    } else {
        return;
    };
    let crash_dir = hsocial_dir.join("state").join("crash-reports");
    let _ = std::fs::create_dir_all(&crash_dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&crash_dir, std::fs::Permissions::from_mode(0o700));
    }
    let file_path = crash_dir.join("native-panics.jsonl");
    let home_str = home_os
        .as_ref()
        .map(|h| h.to_string_lossy().into_owned())
        .unwrap_or_default();
    let scrub = |s: &str, max: usize| -> String {
        let cleaned = if !home_str.is_empty() {
            s.replace(&home_str, "<HOME>")
        } else {
            s.to_string()
        };
        cleaned.chars().take(max).collect()
    };
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let record = serde_json::json!({
        "id": format!("nat_{secs}"),
        "at": unix_secs_to_iso8601(secs),
        "layer": "native",
        "kind": scrub(kind, 48),
        "title": scrub(title, 180),
        "message": scrub(title, 800),
        "stack": scrub(detail, 3500),
    });
    if std::fs::symlink_metadata(&file_path).is_ok_and(|m| m.file_type().is_symlink()) {
        return;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).append(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
        #[cfg(target_os = "macos")]
        opts.custom_flags(0x0100); // O_NOFOLLOW on macOS
    }
    if let Ok(mut f) = opts.open(&file_path) {
        if let Ok(meta) = f.metadata() {
            if meta.len() > 256 * 1024 {
                let _ = f.set_len(0);
            }
        }
        let _ = writeln!(f, "{record}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "Native Rust panic".to_string()
        };
        record_native_crash("rust_panic", &msg, &format!("panic at {loc}: {msg}"));
        prev_hook(info);
    }));

    let img_client = image_proxy::build_http_client()
        .map_err(|_| {
            eprintln!("[hsocial-tauri] image client unavailable");
        })
        .ok();

    let app = tauri::Builder::default()
        .manage(downloads::Downloads::default())
        .manage(island::IslandStore::default())
        .register_asynchronous_uri_scheme_protocol("hsocial-img", move |_ctx, req, responder| {
            let client = img_client.clone();
            tauri::async_runtime::spawn(async move {
                let resp = image_proxy::handle_image_request(client, req).await;
                responder.respond(resp);
            });
        })
        .setup(|app| {
            let bridge = BridgeClient::new(app.handle().clone());
            let warm = bridge.clone();
            tauri::async_runtime::spawn(async move {
                warm.warmup().await;
            });
            app.manage(bridge);
            island::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bridge_rpc,
            bridge_cancel,
            open_external,
            pick_path,
            save_text_file,
            downloads::begin_download,
            downloads::write_download,
            downloads::end_download,
            try_read_desktop_chrome_port_silent,
            pick_and_read_preview_file,
            reload_authorized_preview_file,
            authorize_desktop_chrome,
            open_macos_files_and_folders,
            open_macos_full_disk_access,
            open_macos_accessibility,
            open_macos_screen_recording,
            reveal_app_in_finder,
            set_theme_bg,
            get_platform,
            island::island_sync,
            island::island_get_state,
            island::island_get_geometry,
            island::island_resize,
            island::island_action,
            island::send_native_notification,
        ])
        .build(tauri::generate_context!())
        .expect("error while building hsocial Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(bridge) = app_handle.try_state::<BridgeClient>() {
                let b = bridge.inner().clone();
                tauri::async_runtime::block_on(async move {
                    b.shutdown().await;
                });
            }
        }
    });
}

#[cfg(test)]
mod diagnostics_tests {
    use super::*;

    #[test]
    fn formats_iso8601_utc_correctly() {
        assert_eq!(unix_secs_to_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(unix_secs_to_iso8601(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(unix_secs_to_iso8601(1_776_902_405), "2026-04-23T00:00:05Z");
    }
}
