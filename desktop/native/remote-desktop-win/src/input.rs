//! Mouse and keyboard input through SendInput, the same way a physical device would send it.

use serde_json::Value;
use std::sync::Mutex;
use windows::Win32::Foundation::RECT;
use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

/// DOM `KeyboardEvent.code` to PS/2 set 1 scan code, and whether the E0 prefix (extended key) is needed.
/// The command keys are already swapped: `Meta*` presses Ctrl and `Control*` presses the Windows key.
fn key(code: &str) -> Option<(u16, bool)> {
    let k = match code {
        "Escape" => (0x01, false), "Digit1" => (0x02, false), "Digit2" => (0x03, false),
        "Digit3" => (0x04, false), "Digit4" => (0x05, false), "Digit5" => (0x06, false),
        "Digit6" => (0x07, false), "Digit7" => (0x08, false), "Digit8" => (0x09, false),
        "Digit9" => (0x0a, false), "Digit0" => (0x0b, false), "Minus" => (0x0c, false),
        "Equal" => (0x0d, false), "Backspace" => (0x0e, false), "Tab" => (0x0f, false),
        "KeyQ" => (0x10, false), "KeyW" => (0x11, false), "KeyE" => (0x12, false), "KeyR" => (0x13, false),
        "KeyT" => (0x14, false), "KeyY" => (0x15, false), "KeyU" => (0x16, false), "KeyI" => (0x17, false),
        "KeyO" => (0x18, false), "KeyP" => (0x19, false), "BracketLeft" => (0x1a, false),
        "BracketRight" => (0x1b, false), "Enter" => (0x1c, false),
        "ControlLeft" => (0x5b, true), // Windows key
        "KeyA" => (0x1e, false), "KeyS" => (0x1f, false), "KeyD" => (0x20, false), "KeyF" => (0x21, false),
        "KeyG" => (0x22, false), "KeyH" => (0x23, false), "KeyJ" => (0x24, false), "KeyK" => (0x25, false),
        "KeyL" => (0x26, false), "Semicolon" => (0x27, false), "Quote" => (0x28, false),
        "Backquote" => (0x29, false), "ShiftLeft" => (0x2a, false), "Backslash" => (0x2b, false),
        "KeyZ" => (0x2c, false), "KeyX" => (0x2d, false), "KeyC" => (0x2e, false), "KeyV" => (0x2f, false),
        "KeyB" => (0x30, false), "KeyN" => (0x31, false), "KeyM" => (0x32, false),
        "Comma" => (0x33, false), "Period" => (0x34, false), "Slash" => (0x35, false),
        "ShiftRight" => (0x36, false), "NumpadMultiply" => (0x37, false), "AltLeft" => (0x38, false),
        "Space" => (0x39, false), "CapsLock" => (0x3a, false),
        "F1" => (0x3b, false), "F2" => (0x3c, false), "F3" => (0x3d, false), "F4" => (0x3e, false),
        "F5" => (0x3f, false), "F6" => (0x40, false), "F7" => (0x41, false), "F8" => (0x42, false),
        "F9" => (0x43, false), "F10" => (0x44, false), "Pause" => (0x45, true), "NumLock" => (0x45, false),
        "ScrollLock" => (0x46, false),
        "Numpad7" => (0x47, false), "Numpad8" => (0x48, false), "Numpad9" => (0x49, false),
        "NumpadSubtract" => (0x4a, false), "Numpad4" => (0x4b, false), "Numpad5" => (0x4c, false),
        "Numpad6" => (0x4d, false), "NumpadAdd" => (0x4e, false), "Numpad1" => (0x4f, false),
        "Numpad2" => (0x50, false), "Numpad3" => (0x51, false), "Numpad0" => (0x52, false),
        "NumpadDecimal" => (0x53, false), "IntlBackslash" => (0x56, false),
        "F11" => (0x57, false), "F12" => (0x58, false),
        "NumpadEqual" => (0x59, false), "F13" => (0x64, false), "F14" => (0x65, false),
        "F15" => (0x66, false), "F16" => (0x67, false), "F17" => (0x68, false), "F18" => (0x69, false),
        "F19" => (0x6a, false), "F20" => (0x6b, false), "F21" => (0x6c, false), "F22" => (0x6d, false),
        "F23" => (0x6e, false), "F24" => (0x76, false),
        "NumpadComma" => (0x7e, false),
        "IntlRo" => (0x73, false), "IntlYen" => (0x7d, false),
        "MetaLeft" => (0x1d, false), // Ctrl
        "MetaRight" => (0x1d, true), // right Ctrl
        "ControlRight" => (0x5c, true), // right Windows key
        "ContextMenu" => (0x5d, true),
        "AltRight" => (0x38, true),
        "Insert" => (0x52, true), "Delete" => (0x53, true), "Home" => (0x47, true), "End" => (0x4f, true),
        "PageUp" => (0x49, true), "PageDown" => (0x51, true),
        "ArrowLeft" => (0x4b, true), "ArrowUp" => (0x48, true), "ArrowRight" => (0x4d, true),
        "ArrowDown" => (0x50, true),
        "NumpadEnter" => (0x1c, true), "NumpadDivide" => (0x35, true),
        "PrintScreen" => (0x37, true),
        "BrowserBack" => (0x6a, true), "BrowserForward" => (0x69, true), "BrowserRefresh" => (0x67, true),
        "BrowserStop" => (0x68, true), "BrowserSearch" => (0x65, true), "BrowserFavorites" => (0x66, true),
        "BrowserHome" => (0x32, true),
        "AudioVolumeMute" => (0x20, true), "AudioVolumeDown" => (0x2e, true), "AudioVolumeUp" => (0x30, true),
        "MediaTrackNext" => (0x19, true), "MediaTrackPrevious" => (0x10, true), "MediaStop" => (0x24, true),
        "MediaPlayPause" => (0x22, true), "LaunchMail" => (0x6c, true),
        "LaunchApp2" => (0x21, true), "LaunchApp1" => (0x6b, true),
        _ => return None,
    };
    Some(k)
}

/// Virtual key for keys the system cannot derive from the scan code alone.
fn virtual_key(scan: u16, extended: bool) -> VIRTUAL_KEY {
    match (scan, extended) {
        (0x45, true) => VK_PAUSE,
        (0x45, false) => VK_NUMLOCK,
        (0x37, true) => VK_SNAPSHOT,
        _ => {
            // The high byte 0xE0 marks an extended key for the scan-to-key translation.
            let code = if extended { 0xE000 | scan } else { scan };
            let vk = unsafe { MapVirtualKeyW(code as u32, MAPVK_VSC_TO_VK_EX) };
            VIRTUAL_KEY(vk as u16)
        }
    }
}

struct Held {
    keys: Vec<(u16, bool)>,
    buttons: [bool; 3],
    at: (i32, i32),
    wheel: (f64, f64),
}

static HELD: Mutex<Option<Held>> = Mutex::new(None);

/// Virtual desktop bounds in pixels, and the selected display's bounds (0 until start).
static SCREEN: Mutex<Screen> = Mutex::new(Screen { desktop: RECT { left: 0, top: 0, right: 0, bottom: 0 }, display: RECT { left: 0, top: 0, right: 0, bottom: 0 } });

#[derive(Clone, Copy)]
pub struct Screen {
    pub desktop: RECT,
    pub display: RECT,
}

pub fn set_screen(desktop: RECT, display: RECT) {
    *SCREEN.lock().unwrap_or_else(|e| e.into_inner()) = Screen { desktop, display };
}

/// Screen bounds of the virtual desktop, from the user32 virtual screen metrics.
pub fn virtual_desktop() -> RECT {
    unsafe {
        RECT {
            left: GetSystemMetrics(SM_XVIRTUALSCREEN),
            top: GetSystemMetrics(SM_YVIRTUALSCREEN),
            right: GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN),
            bottom: GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    }
}

/// Sends the inputs in order. The system may take only part of them when another hook or window is busy,
/// so the remainder is retried a few times instead of being lost.
fn send(inputs: &[INPUT]) -> bool {
    let mut left = inputs;
    let mut tries = 0;
    while !left.is_empty() {
        let sent = unsafe { SendInput(left, std::mem::size_of::<INPUT>() as i32) } as usize;
        if sent >= left.len() { return true; }
        if sent == 0 {
            let err = unsafe { windows::Win32::Foundation::GetLastError() };
            // Access denied means the foreground window belongs to an elevated process; retrying cannot help.
            if err.0 == 5 { return false; }
        }
        left = &left[sent..];
        tries += 1;
        if tries > 100 {
            eprintln!("[remote-desktop] SendInput dropped {} inputs", left.len());
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    true
}

fn key_input(scan: u16, extended: bool, up: bool) -> INPUT {
    let mut flags = KEYEVENTF_SCANCODE;
    if extended { flags |= KEYEVENTF_EXTENDEDKEY; }
    if up { flags |= KEYEVENTF_KEYUP; }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: virtual_key(scan, extended), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn unicode_input(unit: u16, up: bool) -> INPUT {
    let mut flags = KEYEVENTF_UNICODE;
    if up { flags |= KEYEVENTF_KEYUP; }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn mouse_input(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

/// Maps 0..1 within the shown display to 0..65535 over the whole virtual desktop.
fn absolute(screen: Screen, x: f64, y: f64) -> (i32, i32) {
    let x = x.clamp(0.0, 1.0);
    let y = y.clamp(0.0, 1.0);
    let d = screen.display;
    let v = screen.desktop;
    let px = d.left as f64 + x * ((d.right - d.left - 1).max(0) as f64);
    let py = d.top as f64 + y * ((d.bottom - d.top - 1).max(0) as f64);
    let vw = (v.right - v.left).max(1) as f64;
    let vh = (v.bottom - v.top).max(1) as f64;
    let nx = ((px - v.left as f64) / (vw - 1.0).max(1.0) * 65535.0).round() as i32;
    let ny = ((py - v.top as f64) / (vh - 1.0).max(1.0) * 65535.0).round() as i32;
    (nx.clamp(0, 65535), ny.clamp(0, 65535))
}

const BUTTON_DOWN: [MOUSE_EVENT_FLAGS; 3] = [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_MIDDLEDOWN];
const BUTTON_UP: [MOUSE_EVENT_FLAGS; 3] = [MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_MIDDLEUP];

fn number(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64).filter(|x| x.is_finite())
}

fn place(held: &mut Held, e: &Value) -> bool {
    let (Some(x), Some(y)) = (number(e, "x"), number(e, "y")) else { return false };
    let screen = *SCREEN.lock().unwrap_or_else(|e| e.into_inner());
    if screen.desktop.right <= screen.desktop.left || screen.display.right <= screen.display.left { return false; }
    let (nx, ny) = absolute(screen, x, y);
    held.at = (nx, ny);
    true
}

fn button_of(e: &Value) -> usize {
    (number(e, "button").unwrap_or(0.0) as i64).clamp(0, 2) as usize
}

fn handle(held: &mut Held, e: &Value) {
    match e.get("t").and_then(Value::as_str) {
        Some("move") => {
            if place(held, e) {
                let (nx, ny) = held.at;
                send(&[mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0)]);
            }
        }
        Some("down") => {
            if place(held, e) {
                let b = button_of(e);
                let (nx, ny) = held.at;
                let mut ev = vec![mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0)];
                ev.push(mouse_input(BUTTON_DOWN[b] | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0));
                if send(&ev) { held.buttons[b] = true; }
            }
        }
        Some("up") => {
            if place(held, e) {
                let b = button_of(e);
                if held.buttons[b] {
                    let (nx, ny) = held.at;
                    if send(&[mouse_input(BUTTON_UP[b] | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0)]) { held.buttons[b] = false; }
                }
            }
        }
        Some("wheel") => {
            let dx = number(e, "dx").unwrap_or(0.0).clamp(-4000.0, 4000.0);
            let dy = number(e, "dy").unwrap_or(0.0).clamp(-4000.0, 4000.0);
            // 120 units are one notch, about 100 pixels. The remainder carries over so slow scrolling still moves.
            held.wheel.0 += dx * 1.2;
            held.wheel.1 += -dy * 1.2; // positive dy scrolls down, a negative wheel delta
            let notches_x = (held.wheel.0 / 120.0).trunc();
            let notches_y = (held.wheel.1 / 120.0).trunc();
            held.wheel.0 -= notches_x * 120.0;
            held.wheel.1 -= notches_y * 120.0;
            let mut ev = Vec::new();
            if notches_x != 0.0 { ev.push(mouse_input(MOUSEEVENTF_HWHEEL, 0, 0, (notches_x as i32).wrapping_mul(120) as u32)); }
            if notches_y != 0.0 { ev.push(mouse_input(MOUSEEVENTF_WHEEL, 0, 0, (notches_y as i32).wrapping_mul(120) as u32)); }
            if !ev.is_empty() { send(&ev); }
        }
        Some("key") => {
            let Some(code) = e.get("code").and_then(Value::as_str) else { return };
            let Some((scan, ext)) = key(code) else { return };
            let down = e.get("down").and_then(Value::as_bool) == Some(true);
            if down {
                if !held.keys.contains(&(scan, ext)) && send(&[key_input(scan, ext, false)]) {
                    held.keys.push((scan, ext));
                }
            } else if let Some(i) = held.keys.iter().position(|k| *k == (scan, ext)) {
                if send(&[key_input(scan, ext, true)]) { held.keys.remove(i); }
            }
        }
        Some("text") => {
            let Some(text) = e.get("text").and_then(Value::as_str) else { return };
            let chars: Vec<char> = text.chars().take(4000).collect();
            let mut batch: Vec<INPUT> = Vec::new();
            let mut units: Vec<u16> = Vec::new();
            let flush_units = |batch: &mut Vec<INPUT>, units: &mut Vec<u16>| {
                if units.is_empty() { return; }
                for &u in units.iter() { batch.push(unicode_input(u, false)); batch.push(unicode_input(u, true)); }
                units.clear();
            };
            for ch in chars {
                if ch == '\n' {
                    flush_units(&mut batch, &mut units);
                    batch.push(key_input(0x1c, false, false));
                    batch.push(key_input(0x1c, false, true));
                } else {
                    let mut buf = [0u16; 2];
                    for u in ch.encode_utf16(&mut buf) { units.push(*u); }
                }
                if batch.len() >= 256 { send(&batch); batch.clear(); }
            }
            flush_units(&mut batch, &mut units);
            if !batch.is_empty() { send(&batch); }
        }
        Some("release") => release(held),
        _ => {}
    }
}

fn release(held: &mut Held) {
    let mut ev = Vec::new();
    for b in 0..3 {
        if held.buttons[b] { ev.push(mouse_input(BUTTON_UP[b], 0, 0, 0)); held.buttons[b] = false; }
    }
    for &(scan, ext) in held.keys.iter() { ev.push(key_input(scan, ext, true)); }
    held.keys.clear();
    if !ev.is_empty() { send(&ev); }
}

/// Handles one `{"op":"input","events":[...]}` command.
pub fn handle_command(events: &[Value]) {
    let mut guard = HELD.lock().unwrap_or_else(|e| e.into_inner());
    let held = guard.get_or_insert_with(|| Held { keys: Vec::new(), buttons: [false; 3], at: (0, 0), wheel: (0.0, 0.0) });
    for e in events { handle(held, e); }
}

/// Releases every key and button this process pressed. Safe to call from any thread, any number of times.
pub fn release_all() {
    let mut guard = HELD.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(held) = guard.as_mut() { release(held); }
}

/// Keeps the display awake while the session is running.
pub fn stay_awake(on: bool) {
    unsafe {
        if on { SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED); }
        else { SetThreadExecutionState(ES_CONTINUOUS); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dom_codes_map_to_scan_codes() {
        assert_eq!(key("KeyA"), Some((0x1e, false)));
        assert_eq!(key("KeyC"), Some((0x2e, false)));
        assert_eq!(key("ArrowUp"), Some((0x48, true)));
        assert_eq!(key("Enter"), Some((0x1c, false)));
        assert_eq!(key("NumpadEnter"), Some((0x1c, true)));
        assert_eq!(key("Space"), Some((0x39, false)));
        assert_eq!(key("F12"), Some((0x58, false)));
        assert_eq!(key("NoSuchKey"), None);
    }

    #[test]
    fn command_keys_are_swapped_back() {
        // Meta presses Ctrl; Control presses the Windows key.
        assert_eq!(key("MetaLeft"), Some((0x1d, false)));
        assert_eq!(key("MetaRight"), Some((0x1d, true)));
        assert_eq!(key("ControlLeft"), Some((0x5b, true)));
        assert_eq!(key("ControlRight"), Some((0x5c, true)));
        assert_eq!(key("AltLeft"), Some((0x38, false)));
        assert_eq!(key("AltRight"), Some((0x38, true)));
    }

    #[test]
    fn absolute_coordinates_span_the_virtual_desktop() {
        let screen = Screen {
            desktop: RECT { left: 0, top: 0, right: 3840, bottom: 2160 },
            display: RECT { left: 0, top: 0, right: 3840, bottom: 2160 },
        };
        assert_eq!(absolute(screen, 0.0, 0.0), (0, 0));
        assert_eq!(absolute(screen, 1.0, 1.0), (65535, 65535));
        assert_eq!(absolute(screen, 0.5, 0.5), (32768, 32768));
        // Clamped.
        assert_eq!(absolute(screen, -3.0, 9.0), (0, 65535));
        // A display right of the main one still lands inside it.
        let two = Screen {
            desktop: RECT { left: 0, top: 0, right: 3840 + 1920, bottom: 2160 },
            display: RECT { left: 3840, top: 0, right: 3840 + 1920, bottom: 1080 },
        };
        let (nx, ny) = absolute(two, 0.0, 0.0);
        assert_eq!(nx, (3840.0f64 / 5759.0 * 65535.0).round() as i32);
        assert_eq!(ny, 0);
    }
}
