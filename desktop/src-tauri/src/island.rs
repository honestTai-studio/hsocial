//! macOS Dynamic Island HUD.
//!
//! A borderless, transparent window configured like a non-activating panel:
//! it never becomes key (clicking it or showing it never takes focus away
//! from the main window), floats above the menu bar, joins every Space and
//! full-screen apps, and is shown with `orderFrontRegardless` instead of
//! `show()` (which would activate it).
//!
//! It only exists on the built-in screen with a camera housing, growing out of
//! the notch. External screens never show it: system notifications cover those.
//! The HUD page owns its size (`island_resize`); `island_sync` only updates
//! content and visibility, so the two never fight over the frame.

use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct IslandStore {
    latest: Mutex<Option<Value>>,
    /// The app wants the island on screen (it still needs a notch screen to appear).
    wanted: Mutex<bool>,
    size: Mutex<Option<(f64, f64)>>,
    /// Where the island is on screen (x, y, w, h; global top-left coordinates). None while hidden.
    #[cfg(target_os = "macos")]
    rect: Mutex<Option<(f64, f64, f64, f64)>>,
}

/// The camera housing the HUD wraps around. `notch: false` = no such screen right now.
#[derive(Debug, Clone, Copy, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IslandGeometry {
    pub notch: bool,
    /// It is the only screen, so nobody can be looking at another one.
    pub sole: bool,
    /// Width of the camera housing in points.
    pub notch_width: f64,
    /// Menu bar / safe-area height in points.
    pub top_inset: f64,
}

#[cfg(target_os = "macos")]
const LABEL: &str = "island";
const MIN_SIZE: (f64, f64) = (160.0, 28.0);
const MAX_SIZE: (f64, f64) = (520.0, 360.0);

#[cfg(target_os = "macos")]
mod mac {
    use super::IslandGeometry;
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSEdgeInsets, NSPoint, NSRect, NSSize};
    use std::ffi::c_void;

    // NSStatusWindowLevel: above the menu bar (NSMainMenuWindowLevel = 24).
    const LEVEL_ABOVE_MENU_BAR: isize = 25;
    // canJoinAllSpaces | stationary | ignoresCycle | fullScreenAuxiliary
    const BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGDisplayRegisterReconfigurationCallback(
            callback: extern "C" fn(u32, u32, *mut c_void),
            user_info: *mut c_void,
        ) -> i32;
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> NSPoint;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *mut c_void);
    }

    /// Pointer position in global top-left coordinates. Safe from any thread.
    pub fn pointer() -> Option<(f64, f64)> {
        unsafe {
            let event = CGEventCreate(std::ptr::null());
            if event.is_null() {
                return None;
            }
            let p = CGEventGetLocation(event);
            CFRelease(event);
            Some((p.x, p.y))
        }
    }

    /// Cocoa measures from the bottom of the primary screen, CoreGraphics from its top.
    pub unsafe fn global_top(frame: NSRect) -> f64 {
        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
        let primary: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
        let p: NSRect = msg_send![primary, frame];
        p.size.height - (frame.origin.y + frame.size.height)
    }

    /// Call from the main thread. The callback fires on it for every display change.
    pub fn watch_displays(callback: extern "C" fn(u32, u32, *mut c_void)) {
        unsafe { CGDisplayRegisterReconfigurationCallback(callback, std::ptr::null_mut()) };
    }

    pub unsafe fn configure(ns_window: *mut AnyObject) {
        let clear: *mut AnyObject = msg_send![objc2::class!(NSColor), clearColor];
        let _: () = msg_send![ns_window, setOpaque: false];
        let _: () = msg_send![ns_window, setBackgroundColor: clear];
        let _: () = msg_send![ns_window, setLevel: LEVEL_ABOVE_MENU_BAR];
        let _: () = msg_send![ns_window, setCollectionBehavior: BEHAVIOR];
        let _: () = msg_send![ns_window, setHasShadow: false];
        let _: () = msg_send![ns_window, invalidateShadow];
        let _: () = msg_send![ns_window, setHidesOnDeactivate: false];
        let _: () = msg_send![ns_window, setMovable: false];
        let _: () = msg_send![ns_window, setIgnoresMouseEvents: false];
    }

    /// The built-in screen with a camera housing, wherever the main window is.
    /// None with the lid closed, or on Macs without a notch.
    pub unsafe fn notch_screen() -> Option<(IslandGeometry, NSRect)> {
        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
        if screens.is_null() {
            return None;
        }
        let count: usize = msg_send![screens, count];
        for i in 0..count {
            let screen: *mut AnyObject = msg_send![screens, objectAtIndex: i];
            let responds: bool = msg_send![screen, respondsToSelector: objc2::sel!(safeAreaInsets)];
            if !responds {
                return None;
            }
            let insets: NSEdgeInsets = msg_send![screen, safeAreaInsets];
            if insets.top <= 0.0 {
                continue;
            }
            let frame: NSRect = msg_send![screen, frame];
            let left: NSRect = msg_send![screen, auxiliaryTopLeftArea];
            let right: NSRect = msg_send![screen, auxiliaryTopRightArea];
            let notch_width = frame.size.width - left.size.width - right.size.width;
            if notch_width > 40.0 && notch_width < frame.size.width / 2.0 {
                return Some((IslandGeometry { notch: true, sole: count == 1, notch_width, top_inset: insets.top }, frame));
            }
        }
        None
    }

    /// Hang the HUD from the top edge, centred on the notch. Cocoa coordinates (origin bottom-left).
    pub unsafe fn place(ns_window: *mut AnyObject, frame: NSRect, w: f64, h: f64) {
        let rect = NSRect {
            origin: NSPoint {
                x: frame.origin.x + ((frame.size.width - w) / 2.0).round(),
                y: frame.origin.y + frame.size.height - h,
            },
            size: NSSize { width: w, height: h },
        };
        let _: () = msg_send![ns_window, setFrame: rect, display: true];
    }

    pub unsafe fn show(ns_window: *mut AnyObject) {
        // Front without activation: the main window keeps key/focus.
        let _: () = msg_send![ns_window, orderFrontRegardless];
    }

    pub unsafe fn hide(ns_window: *mut AnyObject) {
        let nil: *mut AnyObject = std::ptr::null_mut();
        let _: () = msg_send![ns_window, orderOut: nil];
    }
}

#[cfg(target_os = "macos")]
fn ns_ptr(win: &tauri::WebviewWindow) -> Option<*mut objc2::runtime::AnyObject> {
    win.ns_window().ok().map(|p| p as *mut objc2::runtime::AnyObject)
}

/// Bring the window in line with what the app wants and which screens exist.
/// All AppKit work happens on the main thread.
#[cfg(target_os = "macos")]
fn apply(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(ns) = handle.get_webview_window(LABEL).as_ref().and_then(ns_ptr) else { return };
        let store = handle.state::<IslandStore>();
        let wanted = *store.wanted.lock().unwrap();
        let size = *store.size.lock().unwrap();
        match unsafe { mac::notch_screen() } {
            Some((geo, frame)) if wanted => {
                let (w, h) = size.unwrap_or(((geo.notch_width + 170.0).round(), geo.top_inset.max(28.0).round()));
                let top = unsafe {
                    mac::place(ns, frame, w, h);
                    mac::show(ns);
                    mac::global_top(frame)
                };
                let left = frame.origin.x + ((frame.size.width - w) / 2.0).round();
                *store.rect.lock().unwrap() = Some((left, top, w, h));
                watch_pointer(&handle);
                let _ = handle.emit_to(LABEL, "hsocial:island-geometry", geo);
            }
            // Never let it land on a screen without a notch.
            _ => {
                *store.rect.lock().unwrap() = None;
                unsafe { mac::hide(ns) }
            }
        }
    });
}

/// The island never becomes the key window, so the web view can't be relied on for hover.
/// Runs only while the island is on screen.
#[cfg(target_os = "macos")]
fn watch_pointer(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut inside = false;
        loop {
            let rect = *app.state::<IslandStore>().rect.lock().unwrap();
            let now = match (rect, mac::pointer()) {
                (Some((x, y, w, h)), Some((px, py))) => px >= x && px < x + w && py >= y - 1.0 && py < y + h,
                _ => false,
            };
            if now != inside {
                inside = now;
                let _ = app.emit_to(LABEL, "hsocial:island-hover", inside);
            }
            if rect.is_none() {
                RUNNING.store(false, Ordering::Release);
                // Shown again in the meantime: carry on unless another watcher already did.
                let shown = app.state::<IslandStore>().rect.lock().unwrap().is_some();
                if !shown || RUNNING.swap(true, Ordering::AcqRel) {
                    return;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    });
}

#[cfg(target_os = "macos")]
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" fn displays_changed(_display: u32, flags: u32, _info: *mut std::ffi::c_void) {
    const BEGIN_CONFIGURATION: u32 = 1;
    if flags & BEGIN_CONFIGURATION != 0 {
        return;
    }
    let Some(app) = APP.get().cloned() else { return };
    std::thread::spawn(move || {
        // NSScreen catches up a moment after CoreGraphics reports the change.
        std::thread::sleep(std::time::Duration::from_millis(500));
        apply(&app);
        let _ = app.emit_to("main", "hsocial:island-available", current_geometry(&app));
    });
}

/// Call once from `setup` (main thread).
pub fn init(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if APP.set(app.clone()).is_ok() {
        mac::watch_displays(displays_changed);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
fn current_geometry(app: &AppHandle) -> IslandGeometry {
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = app.run_on_main_thread(move || {
        let geo = unsafe { mac::notch_screen() }.map(|(geo, _)| geo).unwrap_or_default();
        let _ = tx.send(geo);
    });
    rx.recv_timeout(std::time::Duration::from_millis(500)).unwrap_or_default()
}

/// Content and visibility. The HUD page owns its size (`island_resize`).
#[tauri::command]
pub async fn island_sync(app: AppHandle, store: State<'_, IslandStore>, payload: Value) -> Result<(), String> {
    let visible = payload.get("visible").and_then(Value::as_bool).unwrap_or(false);
    *store.latest.lock().unwrap() = Some(payload.clone());
    *store.wanted.lock().unwrap() = visible;

    #[cfg(target_os = "macos")]
    {
        if visible && app.get_webview_window(LABEL).is_none() {
            let url = tauri::WebviewUrl::App("index.html?window=island".into());
            let win = tauri::WebviewWindowBuilder::new(&app, LABEL, url)
                .title("hsocial-island")
                .decorations(false)
                .transparent(true)
                .background_color(tauri::window::Color(0, 0, 0, 0))
                .shadow(false)
                .resizable(false)
                .minimizable(false)
                .maximizable(false)
                .closable(false)
                .skip_taskbar(true)
                .focusable(false)
                .focused(false)
                .accept_first_mouse(true)
                .visible(false)
                .inner_size(300.0, 36.0)
                .build()
                .map_err(|err| format!("failed to create dynamic island window: {err}"))?;
            let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(ns) = handle.get_webview_window(LABEL).as_ref().and_then(ns_ptr) {
                    unsafe { mac::configure(ns) };
                }
            });
        }
        let _ = app.emit_to(LABEL, "hsocial:island-state", &payload);
        apply(&app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub fn island_get_state(store: State<'_, IslandStore>) -> Option<Value> {
    store.latest.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
pub async fn island_get_geometry(app: AppHandle) -> IslandGeometry {
    #[cfg(target_os = "macos")]
    {
        current_geometry(&app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        IslandGeometry::default()
    }
}

#[tauri::command]
pub async fn island_resize(app: AppHandle, store: State<'_, IslandStore>, width: f64, height: f64) -> Result<(), String> {
    let next = (
        width.clamp(MIN_SIZE.0, MAX_SIZE.0).round(),
        height.clamp(MIN_SIZE.1, MAX_SIZE.1).round(),
    );
    if store.size.lock().unwrap().replace(next) == Some(next) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    apply(&app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub async fn island_action(app: AppHandle, action: Value) -> Result<(), String> {
    let focus_main = action.get("focusMain").and_then(|v| v.as_bool()).unwrap_or(false);
    let _ = app.emit_to("main", "hsocial:island-action", &action);
    if focus_main {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn send_native_notification(
    title: String,
    subtitle: Option<String>,
    body: String,
    sound: Option<bool>,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let clean_title = title.chars().take(120).collect::<String>();
        let clean_sub = subtitle.unwrap_or_default().chars().take(120).collect::<String>();
        let clean_body = body.chars().take(260).collect::<String>();
        let script = if sound.unwrap_or(false) {
            "on run argv\n  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name \"Glass\"\nend run"
        } else {
            "on run argv\n  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run"
        };
        let status = tokio::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .arg(clean_body)
            .arg(clean_title)
            .arg(clean_sub)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        Ok(status.success())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, subtitle, body, sound);
        Ok(false)
    }
}
