//! macOS Dynamic Island HUD.
//!
//! Industry-standard macOS notch architecture (matching TheBoringNotch / DynamicNotchKit):
//! - Fixed-size transparent, borderless, non-activating window anchored flush to the top
//!   of the built-in notch screen. **The native `NSWindow` never resizes on hover, expand,
//!   or collapse** — all morphing happens inside the fixed transparent canvas so `WKWebView`
//!   never reallocates its out-of-process backing store or flashes between AppKit/WebKit frames.
//! - Dynamic click-through (`setIgnoresMouseEvents`): the window ignores mouse events by
//!   default so transparent canvas areas around and below the notch pass clicks straight
//!   through to the menu bar and apps underneath, switching to interactive only while the
//!   pointer is inside the active visual pill (`hit_rect`).
//! - Never becomes key, floats above the menu bar (`NSMainMenuWindowLevel + 3`), joins every
//!   Space and full-screen apps, disables WebKit background throttling so animations stay smooth
//!   while other apps are focused, and stays hidden until the HUD paints its first frame.

use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq)]
struct PlacedCanvas {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    global_top: f64,
}

#[derive(Default)]
struct IslandInner {
    latest: Option<Value>,
    /// The app wants the island on screen (it still needs a notch screen to appear).
    wanted: bool,
    /// Visual pill size reported by the HUD for click-through hit-testing ONLY.
    hit_size: Option<(f64, f64)>,
    #[cfg(target_os = "macos")]
    ready: bool,
    #[cfg(target_os = "macos")]
    shown: bool,
    #[cfg(target_os = "macos")]
    placed: Option<PlacedCanvas>,
    #[cfg(target_os = "macos")]
    last_geo: Option<IslandGeometry>,
    /// Active interactive pill rect in global top-left coordinates (x, y, w, h). None while hidden.
    #[cfg(target_os = "macos")]
    hit_rect: Option<(f64, f64, f64, f64)>,
    /// Cached `ignoresMouseEvents` flag so AppKit is only touched on state transitions.
    #[cfg(target_os = "macos")]
    ignoring_mouse: bool,
}

#[derive(Default)]
pub struct IslandStore {
    inner: Mutex<IslandInner>,
}

/// The camera housing the HUD wraps around. `notch: false` = no such screen right now.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Default)]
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
const MIN_HIT: (f64, f64) = (160.0, 28.0);
const MAX_HIT: (f64, f64) = (460.0, 360.0);
const CANVAS_MIN_WIDTH: f64 = 500.0;
const CANVAS_HEIGHT: f64 = 380.0;

/// Round up to an even integer so centered pills inside the fixed canvas never land on 0.5px.
fn even_round(v: f64) -> f64 {
    let r = v.round();
    if (r as i64) % 2 == 0 { r } else { r + 1.0 }
}

/// Fixed transparent canvas dimensions for a given notch screen.
fn canvas_size(geo: IslandGeometry) -> (f64, f64) {
    let w = even_round((geo.notch_width + 260.0).max(CANVAS_MIN_WIDTH));
    (w, CANVAS_HEIGHT)
}

fn default_hit_size(geo: IslandGeometry) -> (f64, f64) {
    (even_round(geo.notch_width + 170.0), geo.top_inset.max(28.0).round())
}

/// Derive global top-left interactive hit-rect from the fixed window origin so hit-testing
/// aligns pixel-for-pixel with the CSS-centered pill inside `WKWebView`.
fn compute_hit_rect(win_x: f64, global_top: f64, canvas_w: f64, hit_w: f64, hit_h: f64) -> (f64, f64, f64, f64) {
    let clamped_w = hit_w.clamp(MIN_HIT.0, canvas_w);
    let clamped_h = hit_h.clamp(MIN_HIT.1, CANVAS_HEIGHT);
    let x = win_x + ((canvas_w - clamped_w) / 2.0).round();
    (x, global_top, clamped_w, clamped_h)
}

fn point_in_hit_rect(rect: Option<(f64, f64, f64, f64)>, pt: Option<(f64, f64)>) -> bool {
    match (rect, pt) {
        (Some((x, y, w, h)), Some((px, py))) => px >= x && px < x + w && py >= y - 2.0 && py < y + h,
        _ => false,
    }
}

fn pointer_near_island(rect: Option<(f64, f64, f64, f64)>, pt: Option<(f64, f64)>) -> bool {
    match (rect, pt) {
        (Some((x, y, w, h)), Some((px, py))) => {
            px >= x - 140.0 && px <= x + w + 140.0 && py >= y - 8.0 && py <= y + h + 160.0
        }
        _ => false,
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{IslandGeometry, PlacedCanvas};
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSEdgeInsets, NSPoint, NSRect, NSSize};
    use std::ffi::c_void;

    // NSMainMenuWindowLevel (24) + 3: reliably above menu bar (24) and status items (25),
    // while staying below popup menus (101) and Spotlight. Matches TheBoringNotch.
    const LEVEL_ABOVE_MENU_BAR: isize = 27;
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

    /// Pointer position in global top-left coordinates. Safe from any thread; needs no Accessibility.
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
        // Start click-through; `sync_mouse_passthrough` enables events only while cursor is on the pill.
        let _: () = msg_send![ns_window, setIgnoresMouseEvents: true];
        let _: () = msg_send![ns_window, setAcceptsMouseMovedEvents: true];
    }

    pub unsafe fn set_ignores_mouse(ns_window: *mut AnyObject, ignore: bool) {
        let _: () = msg_send![ns_window, setIgnoresMouseEvents: ignore];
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

    /// Compute and apply the fixed canvas frame anchored to the top-center of the notch screen.
    pub unsafe fn target_canvas(frame: NSRect, canvas_w: f64, canvas_h: f64) -> PlacedCanvas {
        let x = frame.origin.x + ((frame.size.width - canvas_w) / 2.0).round();
        let y = frame.origin.y + frame.size.height - canvas_h;
        let global_top = global_top(frame);
        PlacedCanvas { x, y, w: canvas_w, h: canvas_h, global_top }
    }

    pub unsafe fn place_canvas(ns_window: *mut AnyObject, target: PlacedCanvas, display: bool) {
        let rect = NSRect {
            origin: NSPoint { x: target.x, y: target.y },
            size: NSSize { width: target.w, height: target.h },
        };
        let _: () = msg_send![ns_window, setFrame: rect, display: display];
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

/// Toggle `ignoresMouseEvents` only on transitions so transparent canvas areas remain click-through.
#[cfg(target_os = "macos")]
fn sync_mouse_passthrough(app: &AppHandle, inside: bool) {
    let ignore = !inside;
    {
        let store = app.state::<IslandStore>();
        let mut inner = store.inner.lock().unwrap();
        if inner.ignoring_mouse == ignore {
            return;
        }
        inner.ignoring_mouse = ignore;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(ns) = handle.get_webview_window(LABEL).as_ref().and_then(ns_ptr) {
            unsafe { mac::set_ignores_mouse(ns, ignore) };
        }
    });
}

/// Bring the fixed-size native canvas in line with desired visibility and connected displays.
/// Never resizes or re-displays an already-placed window on hover/expand/collapse.
#[cfg(target_os = "macos")]
fn apply(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(ns) = handle.get_webview_window(LABEL).as_ref().and_then(ns_ptr) else { return };
        let screen = unsafe { mac::notch_screen() };

        let (emit_geo, should_watch, initial_inside) = {
            let store = handle.state::<IslandStore>();
            let mut inner = store.inner.lock().unwrap();

            match screen {
                Some((geo, frame)) if inner.wanted => {
                    let (canvas_w, canvas_h) = canvas_size(geo);
                    let target = unsafe { mac::target_canvas(frame, canvas_w, canvas_h) };

                    if inner.placed != Some(target) {
                        unsafe { mac::place_canvas(ns, target, inner.shown) };
                        inner.placed = Some(target);
                    }

                    let emit_geo = if inner.last_geo != Some(geo) {
                        inner.last_geo = Some(geo);
                        Some(geo)
                    } else {
                        None
                    };

                    if inner.ready {
                        let (hit_w, hit_h) = inner.hit_size.unwrap_or_else(|| default_hit_size(geo));
                        let hit_rect = compute_hit_rect(target.x, target.global_top, target.w, hit_w, hit_h);
                        inner.hit_rect = Some(hit_rect);

                        let inside = point_in_hit_rect(Some(hit_rect), mac::pointer());
                        let ignore = !inside;
                        if inner.ignoring_mouse != ignore {
                            unsafe { mac::set_ignores_mouse(ns, ignore) };
                            inner.ignoring_mouse = ignore;
                        }

                        if !inner.shown {
                            unsafe { mac::show(ns) };
                            inner.shown = true;
                        }
                        (emit_geo, true, Some(inside))
                    } else {
                        // Wait for the HUD page to render its first frame before ordering front.
                        (emit_geo, false, None)
                    }
                }
                // Never let it land on a screen without a notch.
                _ => {
                    inner.hit_rect = None;
                    inner.hit_size = None;
                    if !inner.ignoring_mouse {
                        unsafe { mac::set_ignores_mouse(ns, true) };
                        inner.ignoring_mouse = true;
                    }
                    if inner.shown {
                        unsafe { mac::hide(ns) };
                        inner.shown = false;
                    }
                    (None, false, None)
                }
            }
        };

        if let Some(geo) = emit_geo {
            let _ = handle.emit_to(LABEL, "hsocial:island-geometry", geo);
        }
        if let Some(inside) = initial_inside {
            if inside {
                let _ = handle.emit_to(LABEL, "hsocial:island-hover", true);
            }
        }
        if should_watch {
            watch_pointer(&handle);
        }
    });
}

/// The island never becomes the key window, and its transparent margins ignore mouse events,
/// so native pointer tracking drives both hover state and exact `ignoresMouseEvents` toggling.
/// Runs only while the island is on screen, using adaptive cadence (60Hz near notch, ~22Hz away).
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
            let rect = app.state::<IslandStore>().inner.lock().unwrap().hit_rect;
            let pt = mac::pointer();
            let now = point_in_hit_rect(rect, pt);
            sync_mouse_passthrough(&app, now);
            if now != inside {
                inside = now;
                let _ = app.emit_to(LABEL, "hsocial:island-hover", inside);
            }
            if rect.is_none() {
                RUNNING.store(false, Ordering::Release);
                // Shown again in the meantime: carry on unless another watcher already did.
                let shown = app.state::<IslandStore>().inner.lock().unwrap().hit_rect.is_some();
                if !shown || RUNNING.swap(true, Ordering::AcqRel) {
                    return;
                }
            }
            let sleep_ms = if inside || pointer_near_island(rect, pt) { 16 } else { 45 };
            std::thread::sleep(std::time::Duration::from_millis(sleep_ms));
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

/// Content and visibility. The HUD page updates its interactive hit region via `island_resize`.
#[tauri::command]
pub async fn island_sync(app: AppHandle, store: State<'_, IslandStore>, payload: Value) -> Result<(), String> {
    let visible = payload.get("visible").and_then(Value::as_bool).unwrap_or(false);
    let needs_apply = {
        let mut inner = store.inner.lock().unwrap();
        let prev_wanted = inner.wanted;
        inner.latest = Some(payload.clone());
        inner.wanted = visible;
        #[cfg(target_os = "macos")]
        {
            prev_wanted != visible || (visible && !inner.shown)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = prev_wanted;
            false
        }
    };

    #[cfg(target_os = "macos")]
    {
        let mut created = false;
        if visible && app.get_webview_window(LABEL).is_none() {
            let (canvas_w, canvas_h) = canvas_size(current_geometry(&app));
            let url = tauri::WebviewUrl::App("index.html?window=island".into());
            let win = tauri::WebviewWindowBuilder::new(&app, LABEL, url)
                .title("hsocial-island")
                .decorations(false)
                .transparent(true)
                .background_color(tauri::window::Color(0, 0, 0, 0))
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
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
                .inner_size(canvas_w, canvas_h)
                .build()
                .map_err(|err| format!("failed to create dynamic island window: {err}"))?;
            let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            {
                let mut inner = store.inner.lock().unwrap();
                inner.ready = false;
                inner.shown = false;
                inner.placed = None;
                inner.last_geo = None;
                inner.ignoring_mouse = true;
            }
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(ns) = handle.get_webview_window(LABEL).as_ref().and_then(ns_ptr) {
                    unsafe { mac::configure(ns) };
                }
            });
            created = true;
        }
        let _ = app.emit_to(LABEL, "hsocial:island-state", &payload);
        if created || needs_apply {
            apply(&app);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, needs_apply);
    Ok(())
}

#[tauri::command]
pub fn island_get_state(store: State<'_, IslandStore>) -> Option<Value> {
    store.inner.lock().ok().and_then(|g| g.latest.clone())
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

/// Update the interactive pill hit-region inside the fixed-size canvas window.
/// Never resizes the native `NSWindow`, eliminating macOS `WKWebView` resize flicker completely.
#[tauri::command]
pub async fn island_resize(app: AppHandle, store: State<'_, IslandStore>, width: f64, height: f64) -> Result<(), String> {
    let next = (
        width.clamp(MIN_HIT.0, MAX_HIT.0).round(),
        height.clamp(MIN_HIT.1, MAX_HIT.1).round(),
    );

    #[cfg(target_os = "macos")]
    {
        let (first_ready, updated_rect) = {
            let mut inner = store.inner.lock().unwrap();
            let size_changed = inner.hit_size.replace(next) != Some(next);
            let first_ready = !inner.ready;
            inner.ready = true;
            if first_ready {
                (true, None)
            } else if size_changed && inner.shown {
                let next_rect = inner
                    .placed
                    .map(|p| compute_hit_rect(p.x, p.global_top, p.w, next.0, next.1));
                if let Some(r) = next_rect {
                    inner.hit_rect = Some(r);
                }
                (false, next_rect)
            } else {
                (false, None)
            }
        };

        if first_ready {
            apply(&app);
        } else if let Some(rect) = updated_rect {
            let inside = point_in_hit_rect(Some(rect), mac::pointer());
            sync_mouse_passthrough(&app, inside);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        store.inner.lock().unwrap().hit_size = Some(next);
        let _ = app;
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canvas_width_is_even_and_accommodates_expanded_card() {
        let mbp14 = IslandGeometry { notch: true, sole: true, notch_width: 185.0, top_inset: 38.0 };
        let (w, h) = canvas_size(mbp14);
        assert_eq!(w as i64 % 2, 0);
        assert!(w >= 500.0);
        assert_eq!(h, CANVAS_HEIGHT);

        let wide_notch = IslandGeometry { notch: true, sole: true, notch_width: 245.0, top_inset: 38.0 };
        let (w2, _) = canvas_size(wide_notch);
        assert_eq!(w2 as i64 % 2, 0);
        assert!(w2 >= 506.0);
    }

    #[test]
    fn hit_rect_centers_cleanly_inside_fixed_canvas() {
        // 1512pt display, 500pt canvas -> win_x = 506
        let closed = compute_hit_rect(506.0, 0.0, 500.0, 350.0, 38.0);
        assert_eq!(closed, (581.0, 0.0, 350.0, 38.0));
        assert!(point_in_hit_rect(Some(closed), Some((700.0, 20.0))));
        // Transparent wings beside the collapsed pill are outside hit_rect (click-through)
        assert!(!point_in_hit_rect(Some(closed), Some((540.0, 20.0))));
        assert!(!point_in_hit_rect(Some(closed), Some((960.0, 20.0))));
        // Area below the collapsed pill is outside hit_rect (click-through)
        assert!(!point_in_hit_rect(Some(closed), Some((700.0, 60.0))));

        let expanded = compute_hit_rect(506.0, 0.0, 500.0, 420.0, 164.0);
        assert_eq!(expanded, (546.0, 0.0, 420.0, 164.0));
        assert!(point_in_hit_rect(Some(expanded), Some((700.0, 140.0))));
        assert!(!point_in_hit_rect(Some(expanded), Some((700.0, 180.0))));
    }
}
