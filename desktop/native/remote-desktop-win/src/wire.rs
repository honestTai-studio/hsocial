//! Packets to the bridge: `[u32 length][u8 type][payload]`, big endian, length counts the type byte.

use serde_json::Value;
use std::io::Write;
use std::sync::Mutex;

pub const VIDEO: u8 = 1;
pub const JSON: u8 = 2;

static OUTPUT: Mutex<()> = Mutex::new(());

/// Writes one whole packet. Never mixes with another packet. If stdout is closed the session is over.
pub fn emit(kind: u8, payload: &[u8]) {
    let len = (payload.len() + 1) as u32;
    let mut packet = Vec::with_capacity(payload.len() + 5);
    packet.extend_from_slice(&len.to_be_bytes());
    packet.push(kind);
    packet.extend_from_slice(payload);
    let _guard = OUTPUT.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = std::io::stdout().lock();
    if out.write_all(&packet).and_then(|_| out.flush()).is_err() {
        // The viewer is gone: release what we hold and stop.
        crate::shutdown();
    }
}

pub fn emit_json(value: &Value) {
    if let Ok(text) = serde_json::to_string(value) {
        emit(JSON, text.as_bytes());
    }
}

/// Type 1: `[u8 key][u32 seq][u16 width][u16 height][u16 avcC length][avcC][AVCC data]`.
pub fn video_packet(key: bool, seq: u32, width: u16, height: u16, avcc: &[u8], data: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(11 + avcc.len() + data.len());
    p.push(u8::from(key));
    p.extend_from_slice(&seq.to_be_bytes());
    p.extend_from_slice(&width.to_be_bytes());
    p.extend_from_slice(&height.to_be_bytes());
    p.extend_from_slice(&(avcc.len() as u16).to_be_bytes());
    p.extend_from_slice(avcc);
    p.extend_from_slice(data);
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_packet_matches_the_protocol_layout() {
        let p = video_packet(true, 0x01020304, 1920, 1080, &[1, 2, 3], &[0xaa, 0xbb]);
        assert_eq!(&p[..11], &[1, 1, 2, 3, 4, 0x07, 0x80, 0x04, 0x38, 0, 3]);
        assert_eq!(&p[11..], &[1, 2, 3, 0xaa, 0xbb]);
        let d = video_packet(false, 2, 640, 360, &[], &[]);
        assert_eq!(&d[..11], &[0, 0, 0, 0, 2, 0x02, 0x80, 0x01, 0x68, 0, 0]);
    }
}
