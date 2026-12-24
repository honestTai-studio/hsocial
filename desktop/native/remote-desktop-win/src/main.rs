// Streams one display as low-latency H.264 and replays mouse and keyboard input, for remote desktop.
// stdin:  one JSON command per line. End of input ends the session.
// stdout: [u32 length][u8 type][payload]. Type 1 is a video frame, type 2 is JSON.
// Video:  [u8 key][u32 seq][u16 width][u16 height][u16 avcC length][avcC][AVCC data], big endian.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod clipboard;
mod convert;
mod encoder;
mod h264;
mod input;
mod wire;

use capture::{Acquired, Capture, Display, OpenError};
use convert::{Converter, Nv12Frame};
use encoder::{Encoded, Encoder, EncoderParams};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_TEXTURE2D_DESC};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_R16G16B16A16_FLOAT;
use windows::Win32::Media::timeBeginPeriod;
use windows::Win32::Media::MediaFoundation::{MFStartup, MFSTARTUP_FULL, MF_VERSION};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};

/// At most this many NV12 textures exist at once: one pending, one last, and those in the encoder.
const MAX_FRAMES: usize = 24;
/// Consecutive capture failures before giving up (one every 400 ms).
const MAX_FAILURES: u32 = 5;
const RETRY_DELAY: Duration = Duration::from_millis(400);
const REFINE_AFTER: Duration = Duration::from_millis(120);
const REFINE_LIMIT: u32 = 4;
const SKIP_DELAY: Duration = Duration::from_millis(50);
const SCAN_EVERY: Duration = Duration::from_secs(1);
/// An input the encoder neither answered nor dropped within this time is treated as dropped.
const STALL_LIMIT: Duration = Duration::from_secs(3);

static STARTED: AtomicBool = AtomicBool::new(false);

// MARK: - Trace (cargo build --features trace prints per-frame timings to stderr)

#[cfg(feature = "trace")]
mod trace {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;

    struct Record {
        captured: Option<Instant>,
        submitted: Instant,
        convert_ms: f64,
    }

    static RECORDS: Mutex<Option<HashMap<u32, Record>>> = Mutex::new(None);

    fn started() -> f64 {
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_secs_f64()
    }

    pub fn record(seq: u32, captured: Option<(Instant, f64)>, submitted: Instant) {
        let mut guard = RECORDS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(seq, Record { captured: captured.map(|c| c.0), submitted, convert_ms: captured.map(|c| c.1).unwrap_or(0.0) });
    }

    pub fn emitted(seq: u32, key: bool, bytes: usize, width: u32, height: u32) {
        let now = Instant::now();
        let record = RECORDS.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(&seq));
        if let Some(r) = record {
            let encode_ms = (now - r.submitted).as_secs_f64() * 1000.0;
            let total_ms = r.captured.map(|c| (now - c).as_secs_f64() * 1000.0).unwrap_or(encode_ms);
            eprintln!(
                "trace {:.3} seq={} key={} {}x{} bytes={} convert_ms={:.2} encode_ms={:.2} total_ms={:.2}",
                started(),
                seq,
                u8::from(key),
                width,
                height,
                bytes,
                r.convert_ms,
                encode_ms,
                total_ms
            );
        }
    }

    pub fn dropped(seq: u32) {
        if let Some(map) = RECORDS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            map.remove(&seq);
        }
    }
}

#[cfg(not(feature = "trace"))]
mod trace {
    use std::time::Instant;

    pub fn record(_seq: u32, _captured: Option<(Instant, f64)>, _submitted: Instant) {}
    pub fn emitted(_seq: u32, _key: bool, _bytes: usize, _width: u32, _height: u32) {}
    pub fn dropped(_seq: u32) {}
}

// MARK: - Session end

/// Releases everything this process holds and exits at once.
pub fn shutdown() -> ! {
    input::release_all();
    std::process::exit(0);
}

fn end_session(code: &str, message: &str) -> ! {
    wire::emit_json(&json!({ "type": "ended", "code": code, "message": message }));
    shutdown();
}

// MARK: - Commands

fn int(o: &Value, key: &str) -> Option<i64> {
    let v = o.get(key)?;
    v.as_i64().or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
}

fn stdin_loop(tx: mpsc::Sender<Value>) {
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {
                let Ok(value) = serde_json::from_slice::<Value>(&line) else { continue };
                match value.get("op").and_then(Value::as_str) {
                    // Input and clipboard act at once on this thread so they stay in order with each other.
                    Some("input") if STARTED.load(Ordering::Relaxed) => {
                        if let Some(events) = value.get("events").and_then(Value::as_array) {
                            input::handle_command(events);
                        }
                    }
                    Some("clipboard") if STARTED.load(Ordering::Relaxed) => clipboard::handle(&value),
                    Some("start") => {
                        STARTED.store(true, Ordering::Relaxed);
                        if tx.send(value).is_err() {
                            break;
                        }
                    }
                    Some("input") | Some("clipboard") => {}
                    _ => {
                        if tx.send(value).is_err() {
                            break;
                        }
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    // End of input means the session is over.
    shutdown();
}

// MARK: - Engine

enum ReconfigError {
    NoDisplay,
    Capture(OpenError),
    Encoder(String),
    Other(String),
}

impl ReconfigError {
    fn detail(&self) -> String {
        match self {
            ReconfigError::NoDisplay => "no display".into(),
            ReconfigError::Capture(OpenError::AccessDenied(m)) | ReconfigError::Capture(OpenError::Failed(m)) => m.clone(),
            ReconfigError::Encoder(m) | ReconfigError::Other(m) => m.clone(),
        }
    }
}

struct Engine {
    rx: Receiver<Value>,

    display_id: u32,
    max_size: u32,
    fps: u32,
    bitrate: u32,
    window: u32,

    displays: Vec<Display>,
    selected_id: u32,
    capture: Option<Capture>,
    device: Option<ID3D11Device>,
    context: Option<ID3D11DeviceContext>,
    converter: Option<Converter>,
    encoder: Option<Encoder>,
    adapter_luid: u64,
    width: u32,
    height: u32,
    avoid_hardware: bool,

    free: Vec<Nv12Frame>,
    pending: Option<Nv12Frame>,
    last: Option<Nv12Frame>,
    in_flight: HashMap<u32, Nv12Frame>,
    pending_captured: Option<(Instant, f64)>,

    seq: u32,
    acked: u32,
    skipped: HashSet<u32>,
    want_key: bool,
    refines: u32,
    last_encode: Instant,
    last_output_seq: u32,
    retry_last_at: Option<Instant>,
    stall_since: Option<Instant>,

    failures: u32,
    retry_at: Option<Instant>,
    next_scan: Instant,
}

impl Engine {
    fn start(cmd: &Value, rx: Receiver<Value>) -> Result<Engine, (&'static str, String)> {
        let mut engine = Engine {
            rx,
            display_id: 0,
            max_size: 2560,
            fps: 60,
            bitrate: 8_000_000,
            window: 3,
            displays: Vec::new(),
            selected_id: 0,
            capture: None,
            device: None,
            context: None,
            converter: None,
            encoder: None,
            adapter_luid: 0,
            width: 0,
            height: 0,
            avoid_hardware: false,
            free: Vec::new(),
            pending: None,
            last: None,
            in_flight: HashMap::new(),
            pending_captured: None,
            seq: 0,
            acked: 0,
            skipped: HashSet::new(),
            want_key: true,
            refines: 0,
            last_encode: Instant::now(),
            last_output_seq: 0,
            retry_last_at: None,
            stall_since: None,
            failures: 0,
            retry_at: None,
            next_scan: Instant::now() + SCAN_EVERY,
        };
        engine.apply(cmd);
        match engine.reconfigure() {
            Ok(()) => Ok(engine),
            Err(e) => {
                eprintln!("[remote-desktop] start failed: {}", e.detail());
                let (code, message) = match e {
                    ReconfigError::NoDisplay => ("no_display", "这台电脑没有可用的显示器"),
                    ReconfigError::Encoder(_) => ("encoder", "这台电脑无法编码视频"),
                    _ => ("capture", "无法采集屏幕，请解锁屏幕或关闭 UAC 提示后重试"),
                };
                Err((code, message.to_string()))
            }
        }
    }

    fn apply(&mut self, o: &Value) {
        if let Some(v) = int(o, "display") {
            self.display_id = v.clamp(0, u32::MAX as i64) as u32;
        }
        if let Some(v) = int(o, "maxSize") {
            self.max_size = v.clamp(640, 3840) as u32;
        }
        if let Some(v) = int(o, "fps") {
            self.fps = v.clamp(10, 60) as u32;
        }
        if let Some(v) = int(o, "bitrate") {
            self.bitrate = v.clamp(200_000, 80_000_000) as u32;
        }
        if let Some(v) = int(o, "window") {
            self.window = v.clamp(1, 20) as u32;
        }
    }

    fn command(&mut self, o: &Value) {
        match o.get("op").and_then(Value::as_str) {
            Some("ack") => {
                if let Some(v) = int(o, "seq") {
                    self.ack(v.clamp(0, u32::MAX as i64) as u32);
                }
            }
            Some("rate") => {
                self.apply(o);
                if let Some(enc) = self.encoder.as_mut() {
                    enc.set_bitrate(self.bitrate);
                }
                self.pump();
            }
            Some("configure") => {
                self.apply(o);
                self.attempt_reconfigure();
            }
            Some("keyframe") => self.keyframe(),
            Some("stop") => end_session("stopped", "已在被控电脑上停止共享屏幕"),
            _ => {}
        }
    }

    // MARK: Setup

    fn teardown(&mut self) {
        input::stay_awake(false);
        // Pictures still inside the old encoder will never be sent; the viewer must not wait for them.
        let dropped: Vec<u32> = self.in_flight.keys().copied().collect();
        for s in dropped {
            trace::dropped(s);
            self.skipped.insert(s);
        }
        self.in_flight.clear();
        self.settle();
        self.encoder = None;
        self.pending = None;
        self.last = None;
        self.free.clear();
        self.pending_captured = None;
        self.converter = None;
        self.capture = None;
        self.device = None;
        self.context = None;
        self.retry_last_at = None;
        self.stall_since = None;
    }

    fn reconfigure(&mut self) -> Result<(), ReconfigError> {
        self.teardown();
        let list = capture::enumerate().map_err(ReconfigError::Other)?;
        if list.is_empty() {
            return Err(ReconfigError::NoDisplay);
        }
        self.displays = list;
        let chosen = self
            .displays
            .iter()
            .find(|d| d.id == self.display_id)
            .or_else(|| self.displays.iter().find(|d| d.main))
            .or_else(|| self.displays.first())
            .cloned()
            .ok_or(ReconfigError::NoDisplay)?;
        self.selected_id = chosen.id;
        let cap = Capture::open(&chosen).map_err(ReconfigError::Capture)?;

        let px_w = cap.upright_width.max(2);
        let px_h = cap.upright_height.max(2);
        let scale = (self.max_size as f64 / px_w.max(px_h) as f64).min(1.0);
        let width = (((px_w as f64 * scale) as u32) & !1).max(2);
        let height = (((px_h as f64 * scale) as u32) & !1).max(2);

        let converter = Converter::new(&cap.device, &cap.context).map_err(ReconfigError::Other)?;
        let params = EncoderParams { width, height, fps: self.fps, bitrate: self.bitrate, adapter_luid: chosen.adapter_luid };
        let encoder = Encoder::new(&cap.device, &cap.context, &params, !self.avoid_hardware).map_err(ReconfigError::Encoder)?;

        self.device = Some(cap.device.clone());
        self.context = Some(cap.context.clone());
        self.capture = Some(cap);
        self.converter = Some(converter);
        self.encoder = Some(encoder);
        self.adapter_luid = chosen.adapter_luid;
        self.width = width;
        self.height = height;
        self.want_key = true;
        self.refines = 0;
        self.last_output_seq = self.seq;
        self.retry_at = None;
        eprintln!("[remote-desktop] streaming display {} ({}x{}) as {}x{}", chosen.id, chosen.width, chosen.height, width, height);
        input::set_screen(input::virtual_desktop(), chosen.rect);
        input::stay_awake(true);
        self.emit_info(&chosen);
        Ok(())
    }

    /// Reconfigure after a failure or a display change. Ends the session when it cannot recover.
    fn attempt_reconfigure(&mut self) {
        match self.reconfigure() {
            Ok(()) => {}
            Err(ReconfigError::NoDisplay) => end_session("no_display", "这台电脑没有可用的显示器"),
            Err(ReconfigError::Encoder(e)) => {
                eprintln!("[remote-desktop] encoder: {e}");
                end_session("encoder", "这台电脑无法编码视频");
            }
            Err(e) => {
                eprintln!("[remote-desktop] reconfigure failed: {}", e.detail());
                self.failures += 1;
                if self.failures > MAX_FAILURES {
                    end_session("capture", "屏幕采集反复中断，请稍后重试");
                }
                self.retry_at = Some(Instant::now() + RETRY_DELAY);
            }
        }
    }

    fn capture_lost(&mut self, why: &str) {
        eprintln!("[remote-desktop] capture lost: {why}");
        self.teardown();
        self.failures += 1;
        if self.failures > MAX_FAILURES {
            end_session("capture", "屏幕采集反复中断，请稍后重试");
        }
        self.attempt_reconfigure();
    }

    fn emit_info(&self, display: &Display) {
        let (cx, cy) = capture::cursor_relative(display.rect);
        let displays: Vec<Value> = self
            .displays
            .iter()
            .map(|d| json!({ "id": d.id, "name": d.name, "width": d.width, "height": d.height, "main": d.main }))
            .collect();
        wire::emit_json(&json!({
            "type": "info",
            "display": display.id,
            "width": display.width,
            "height": display.height,
            "cursor": { "x": cx, "y": cy },
            "displays": displays,
        }));
    }

    fn scan_displays(&mut self) {
        let now = Instant::now();
        if now < self.next_scan {
            return;
        }
        self.next_scan = now + SCAN_EVERY;
        if self.capture.is_none() {
            return;
        }
        let Ok(list) = capture::enumerate() else { return };
        if list.is_empty() {
            end_session("no_display", "这台电脑没有可用的显示器");
        }
        let same = list.len() == self.displays.len()
            && list.iter().zip(self.displays.iter()).all(|(a, b)| {
                a.id == b.id
                    && a.name == b.name
                    && a.width == b.width
                    && a.height == b.height
                    && a.main == b.main
                    && a.rect.left == b.rect.left
                    && a.rect.top == b.rect.top
                    && a.rect.right == b.rect.right
                    && a.rect.bottom == b.rect.bottom
            });
        if !same {
            eprintln!("[remote-desktop] display layout changed");
            self.displays = list;
            self.attempt_reconfigure();
        }
    }

    // MARK: Capture

    fn capture_step(&mut self, timeout_ms: u32) -> bool {
        let Some(cap) = self.capture.as_ref() else { return false };
        let acquired = cap.acquire(timeout_ms);
        let mut produced = false;
        match acquired {
            Acquired::Timeout => {}
            Acquired::Frame { texture, presented } => {
                if presented {
                    if let Some(texture) = texture.as_ref() {
                        produced = self.convert(texture);
                    }
                }
                if let Some(cap) = self.capture.as_ref() {
                    cap.release();
                }
            }
            Acquired::Lost(why) => self.capture_lost(&why),
            Acquired::Failed(why) => self.capture_lost(&why),
        }
        if produced {
            self.failures = 0;
        }
        produced
    }

    fn convert(&mut self, texture: &ID3D11Texture2D) -> bool {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        let hdr = match desc.Format {
            DXGI_FORMAT_R16G16B16A16_FLOAT => 1u32,
            _ => 0u32,
        };
        let Some(frame) = self.take_frame() else {
            eprintln!("[remote-desktop] frame pool exhausted, skipping a picture");
            return false;
        };
        let started = Instant::now();
        let result = match (self.capture.as_ref(), self.converter.as_ref()) {
            (Some(cap), Some(converter)) => converter.convert(texture, &frame, desc.Width, desc.Height, cap.rotation, hdr),
            _ => Err("no capture".to_string()),
        };
        if let Err(e) = result {
            eprintln!("[remote-desktop] convert failed: {e}");
            self.free.push(frame);
            return false;
        }
        let convert_ms = started.elapsed().as_secs_f64() * 1000.0;
        let old = self.pending.replace(frame);
        if let Some(old) = old {
            if !self.is_referenced(old.raw()) {
                self.free.push(old);
            }
        }
        self.pending_captured = Some((started, convert_ms));
        self.refines = 0;
        true
    }

    fn frame_count(&self) -> usize {
        self.free.len() + usize::from(self.pending.is_some()) + usize::from(self.last.is_some()) + self.in_flight.len()
    }

    fn take_frame(&mut self) -> Option<Nv12Frame> {
        if let Some(f) = self.free.pop() {
            return Some(f);
        }
        if self.frame_count() >= MAX_FRAMES {
            return None;
        }
        let device = self.device.as_ref()?;
        match convert::create_nv12_frame(device, self.width, self.height) {
            Ok(f) => Some(f),
            Err(e) => {
                eprintln!("[remote-desktop] {e}");
                None
            }
        }
    }

    fn is_referenced(&self, ptr: *mut core::ffi::c_void) -> bool {
        self.last.as_ref().is_some_and(|f| f.raw() == ptr)
            || self.pending.as_ref().is_some_and(|f| f.raw() == ptr)
            || self.in_flight.values().any(|f| f.raw() == ptr)
    }

    // MARK: Encoding

    fn pump(&mut self) {
        let Some(frame) = self.pending.take() else { return };
        let ready = self.encoder.as_ref().is_some_and(Encoder::ready);
        if !ready || self.seq.wrapping_sub(self.acked) >= self.window {
            self.pending = Some(frame);
            return;
        }
        self.encode(frame);
    }

    fn encode(&mut self, frame: Nv12Frame) {
        self.seq += 1;
        let n = self.seq;
        let key = self.want_key;
        self.want_key = false;
        self.last_encode = Instant::now();
        let submitted = self.last_encode;

        let old_last = self.last.replace(frame.clone());
        if let Some(old) = old_last {
            if old.raw() != frame.raw() && !self.is_referenced(old.raw()) {
                self.free.push(old);
            }
        }
        self.in_flight.insert(n, frame.clone());
        if self.stall_since.is_none() {
            self.stall_since = Some(submitted);
        }
        trace::record(n, self.pending_captured.take(), submitted);

        let context = match self.context.as_ref() {
            Some(c) => c.clone(),
            None => {
                self.skip(n, true);
                return;
            }
        };
        let result = match self.encoder.as_mut() {
            Some(enc) => enc.submit(&frame, n, key, &context),
            None => Err("no encoder".into()),
        };
        match result {
            Ok(outputs) => self.handle_outputs(outputs),
            Err(e) => {
                eprintln!("[remote-desktop] encode failed: {e}");
                self.skip(n, true);
                self.rebuild_encoder();
            }
        }
    }

    fn poll_encoder(&mut self) {
        let result = match self.encoder.as_mut() {
            Some(enc) => enc.poll(),
            None => return,
        };
        match result {
            Ok(outputs) => self.handle_outputs(outputs),
            Err(e) => {
                eprintln!("[remote-desktop] encoder failed: {e}");
                self.rebuild_encoder();
            }
        }
    }

    /// The hardware encoder broke: continue with a fresh software one.
    fn rebuild_encoder(&mut self) {
        self.avoid_hardware = true;
        let dropped: Vec<u32> = self.in_flight.keys().copied().collect();
        for s in dropped {
            trace::dropped(s);
            self.skipped.insert(s);
        }
        self.in_flight.clear();
        self.settle();
        self.encoder = None;
        self.want_key = true;
        self.stall_since = None;
        let (Some(device), Some(context)) = (self.device.clone(), self.context.clone()) else {
            end_session("encoder", "这台电脑无法编码视频");
        };
        let params = EncoderParams { width: self.width, height: self.height, fps: self.fps, bitrate: self.bitrate, adapter_luid: self.adapter_luid };
        match Encoder::new(&device, &context, &params, false) {
            Ok(enc) => {
                self.encoder = Some(enc);
                self.last_output_seq = self.seq;
                self.retry_last_at = Some(Instant::now() + SKIP_DELAY);
            }
            Err(e) => {
                eprintln!("[remote-desktop] encoder: {e}");
                end_session("encoder", "这台电脑无法编码视频");
            }
        }
    }

    fn handle_outputs(&mut self, outputs: Vec<Encoded>) {
        for out in outputs {
            if out.seq == 0 {
                continue;
            }
            // Inputs the encoder skipped over will never be acknowledged by the viewer.
            if out.seq > self.last_output_seq + 1 {
                for s in (self.last_output_seq + 1)..out.seq {
                    if self.in_flight.contains_key(&s) {
                        self.skip(s, false);
                    }
                }
            }
            if out.seq > self.last_output_seq {
                self.last_output_seq = out.seq;
            }
            if out.dropped {
                trace::dropped(out.seq);
                self.skip(out.seq, out.key);
                continue;
            }
            if let Some(frame) = self.in_flight.remove(&out.seq) {
                if !self.is_referenced(frame.raw()) {
                    self.free.push(frame);
                }
            }
            self.stall_since = if self.in_flight.is_empty() { None } else { Some(Instant::now()) };
            let packet = wire::video_packet(out.key, out.seq, self.width as u16, self.height as u16, &out.avcc, &out.data);
            trace::emitted(out.seq, out.key, out.avcc.len() + out.data.len(), self.width, self.height);
            wire::emit(wire::VIDEO, &packet);
        }
    }

    fn settle(&mut self) {
        let acked = self.acked;
        self.skipped.retain(|&s| s > acked);
        while self.skipped.remove(&(self.acked + 1)) {
            self.acked += 1;
        }
    }

    /// A picture that was never sent will never be acknowledged. The next one builds on what was.
    fn skip(&mut self, n: u32, broken: bool) {
        if let Some(frame) = self.in_flight.remove(&n) {
            if !self.is_referenced(frame.raw()) {
                self.free.push(frame);
            }
        }
        self.skipped.insert(n);
        self.settle();
        if broken {
            self.want_key = true;
        }
        self.retry_last_at = Some(Instant::now() + SKIP_DELAY);
    }

    fn ack(&mut self, v: u32) {
        if v <= self.seq && v > self.acked {
            self.acked = v;
        }
        self.settle();
        self.pump();
    }

    fn keyframe(&mut self) {
        self.want_key = true;
        if self.pending.is_none() {
            if let Some(last) = self.last.clone() {
                self.pending = Some(last);
                self.pending_captured = None;
            }
        }
        self.pump();
    }

    /// The last picture of a movement is coarse. Once the screen rests, send it again a few times.
    fn refine(&mut self) {
        if self.pending.is_some() || self.refines >= REFINE_LIMIT {
            return;
        }
        if self.seq != self.acked {
            return;
        }
        if self.last_encode.elapsed() < REFINE_AFTER {
            return;
        }
        let Some(last) = self.last.clone() else { return };
        self.refines += 1;
        self.pending = Some(last);
        self.pending_captured = None;
        self.pump();
    }

    /// After a skip, try the last picture again shortly, once the encoder has caught up.
    fn retry_last(&mut self) {
        let Some(at) = self.retry_last_at else { return };
        if Instant::now() < at {
            return;
        }
        self.retry_last_at = None;
        if self.pending.is_none() {
            if let Some(last) = self.last.clone() {
                self.pending = Some(last);
                self.pending_captured = None;
            }
        }
        self.pump();
    }

    /// An input the encoder never answered is treated as dropped so the stream cannot stall.
    fn watchdog(&mut self) {
        if self.in_flight.is_empty() {
            self.stall_since = None;
            return;
        }
        let now = Instant::now();
        let Some(since) = self.stall_since else {
            self.stall_since = Some(now);
            return;
        };
        if now.duration_since(since) < STALL_LIMIT {
            return;
        }
        if let Some(oldest) = self.in_flight.keys().min().copied() {
            eprintln!("[remote-desktop] encoder did not answer picture {oldest}, skipping it");
            trace::dropped(oldest);
            self.skip(oldest, false);
            self.stall_since = Some(now);
        }
    }

    fn run(mut self) -> ! {
        loop {
            while let Ok(cmd) = self.rx.try_recv() {
                self.command(&cmd);
            }
            if self.capture.is_none() {
                if self.retry_at.is_none_or(|t| Instant::now() >= t) {
                    self.attempt_reconfigure();
                } else {
                    std::thread::sleep(Duration::from_millis(2));
                }
                continue;
            }
            self.poll_encoder();
            self.pump();
            self.refine();
            self.retry_last();
            self.watchdog();
            self.scan_displays();
            if self.capture.is_none() {
                continue;
            }
            // With something in the encoder, poll tightly so its output goes out at once.
            let timeout = if self.in_flight.is_empty() { 10 } else { 0 };
            let got = self.capture_step(timeout);
            if got {
                self.pump();
                self.poll_encoder();
            } else if !self.in_flight.is_empty() {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = timeBeginPeriod(1);
        let _ = MFStartup(MF_VERSION, MFSTARTUP_FULL);
    }
    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || stdin_loop(tx));

    let mut first = match rx.recv() {
        Ok(v) => v,
        Err(_) => shutdown(),
    };
    while first.get("op").and_then(Value::as_str) != Some("start") {
        first = match rx.recv() {
            Ok(v) => v,
            Err(_) => shutdown(),
        };
    }
    let engine = match Engine::start(&first, rx) {
        Ok(engine) => engine,
        Err((code, message)) => end_session(code, &message),
    };
    engine.run();
}
