//! Clipboard read and write as Unicode text, the same clipboard the user sees.

use serde_json::json;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::*;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;

const TEXT: u32 = CF_UNICODETEXT.0 as u32;

/// Text from other systems comes with `\n`; Windows programs expect `\r\n`.
fn to_crlf(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push_str("\r\n");
        } else if c == '\n' {
            out.push_str("\r\n");
        } else {
            out.push(c);
        }
    }
    out
}

/// Windows programs put `\r\n` on the clipboard; the viewers on other systems expect `\n`.
fn from_crlf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn open_clipboard() -> bool {
    for _ in 0..8 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    false
}

fn read() -> Option<String> {
    if !open_clipboard() {
        return None;
    }
    let result = (|| {
        if unsafe { IsClipboardFormatAvailable(TEXT) }.is_err() {
            return None;
        }
        let handle = unsafe { GetClipboardData(TEXT) }.ok()?;
        let global = HGLOBAL(handle.0);
        let ptr = unsafe { GlobalLock(global) } as *const u16;
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while len < 4 * 1024 * 1024 && unsafe { *ptr.add(len) } != 0 {
            len += 1;
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        let text = String::from_utf16_lossy(slice);
        let _ = unsafe { GlobalUnlock(global) };
        Some(from_crlf(&text))
    })();
    unsafe {
        let _ = CloseClipboard();
    }
    result
}

fn write(text: &str) -> bool {
    let wide: Vec<u16> = to_crlf(text).encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * 2;
    unsafe {
        let Ok(global) = GlobalAlloc(GMEM_MOVEABLE, bytes) else { return false };
        let ptr = GlobalLock(global) as *mut u16;
        if ptr.is_null() {
            let _ = GlobalFree(Some(global));
            return false;
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        let _ = GlobalUnlock(global);
        if !open_clipboard() {
            let _ = GlobalFree(Some(global));
            return false;
        }
        // After SetClipboardData succeeds the system owns the memory.
        let ok = EmptyClipboard().is_ok() && SetClipboardData(TEXT, Some(HANDLE(global.0))).is_ok();
        let _ = CloseClipboard();
        if !ok {
            let _ = GlobalFree(Some(global));
        }
        ok
    }
}

/// One `{"op":"clipboard","id":n,"text":"..."}` command. Always answers.
pub fn handle(o: &serde_json::Value) {
    let id = o.get("id").and_then(serde_json::Value::as_i64).unwrap_or(0);
    let text = match o.get("text").and_then(serde_json::Value::as_str) {
        Some(t) => {
            let _ = write(t);
            None
        }
        None => Some(read().unwrap_or_default()),
    };
    let change = unsafe { GetClipboardSequenceNumber() };
    let answer = match text {
        // After a write the answer carries no text, so the other side does not copy it straight back.
        Some(t) => {
            let t: String = t.chars().take(200_000).collect();
            json!({ "type": "clipboard", "id": id, "text": t, "change": change })
        }
        None => json!({ "type": "clipboard", "id": id, "text": "", "change": change }),
    };
    crate::wire::emit_json(&answer);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_endings_are_translated() {
        assert_eq!(to_crlf("a\nb\r\nc\rd"), "a\r\nb\r\nc\r\nd");
        assert_eq!(to_crlf("plain"), "plain");
        assert_eq!(from_crlf("a\r\nb\nc"), "a\nb\nc");
    }
}
