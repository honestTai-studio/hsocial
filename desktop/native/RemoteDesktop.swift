import AppKit
import CoreMedia
import Foundation
import IOKit.pwr_mgt
import ScreenCaptureKit
import VideoToolbox

// Streams one display as low-latency H.264 and replays mouse and keyboard input, for remote desktop.
// stdin:  one JSON command per line. End of input ends the session.
// stdout: [u32 length][u8 type][payload]. Type 1 is a video frame, type 2 is JSON.
// Video:  [u8 key][u32 seq][u16 width][u16 height][u16 avcC length][avcC][AVCC data], big endian.

typealias Object = [String: Any]

let outputLock = NSLock()
func emit(_ type: UInt8, _ payload: Data) {
    var packet = Data(capacity: payload.count + 5)
    withUnsafeBytes(of: UInt32(payload.count + 1).bigEndian) { packet.append(contentsOf: $0) }
    packet.append(type)
    packet.append(payload)
    outputLock.lock()
    defer { outputLock.unlock() }
    packet.withUnsafeBytes { raw in
        var off = 0
        while off < raw.count {
            let n = write(1, raw.baseAddress! + off, raw.count - off)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { exit(0) }
            off += n
        }
    }
}
func emit(_ object: Object) {
    if let data = try? JSONSerialization.data(withJSONObject: object) { emit(2, data) }
}
func end(_ code: String, _ message: String) -> Never {
    emit(["type": "ended", "code": code, "message": message])
    exit(0)
}

// MARK: - Input

/// DOM KeyboardEvent.code to macOS virtual key.
let keyCodes: [String: CGKeyCode] = [
    "KeyA": 0, "KeyS": 1, "KeyD": 2, "KeyF": 3, "KeyH": 4, "KeyG": 5, "KeyZ": 6, "KeyX": 7, "KeyC": 8, "KeyV": 9,
    "IntlBackslash": 10, "KeyB": 11, "KeyQ": 12, "KeyW": 13, "KeyE": 14, "KeyR": 15, "KeyY": 16, "KeyT": 17,
    "Digit1": 18, "Digit2": 19, "Digit3": 20, "Digit4": 21, "Digit6": 22, "Digit5": 23, "Equal": 24, "Digit9": 25,
    "Digit7": 26, "Minus": 27, "Digit8": 28, "Digit0": 29, "BracketRight": 30, "KeyO": 31, "KeyU": 32,
    "BracketLeft": 33, "KeyI": 34, "KeyP": 35, "Enter": 36, "KeyL": 37, "KeyJ": 38, "Quote": 39, "KeyK": 40,
    "Semicolon": 41, "Backslash": 42, "Comma": 43, "Slash": 44, "KeyN": 45, "KeyM": 46, "Period": 47, "Tab": 48,
    "Space": 49, "Backquote": 50, "Backspace": 51, "Escape": 53, "CapsLock": 57,
    "MetaRight": 54, "MetaLeft": 55, "ShiftLeft": 56, "AltLeft": 58, "ControlLeft": 59, "ShiftRight": 60, "AltRight": 61, "ControlRight": 62,
    "NumpadDecimal": 65, "NumpadMultiply": 67, "NumpadAdd": 69, "NumLock": 71, "NumpadDivide": 75, "NumpadEnter": 76,
    "NumpadSubtract": 78, "NumpadEqual": 81, "Numpad0": 82, "Numpad1": 83, "Numpad2": 84, "Numpad3": 85, "Numpad4": 86,
    "Numpad5": 87, "Numpad6": 88, "Numpad7": 89, "Numpad8": 91, "Numpad9": 92,
    "F5": 96, "F6": 97, "F7": 98, "F3": 99, "F8": 100, "F9": 101, "F11": 103, "F10": 109, "F12": 111,
    "Home": 115, "PageUp": 116, "Delete": 117, "F4": 118, "End": 119, "F2": 120, "PageDown": 121, "F1": 122,
    "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126,
]
let modifierFlags: [CGKeyCode: CGEventFlags] = [
    54: .maskCommand, 55: .maskCommand, 56: .maskShift, 60: .maskShift,
    58: .maskAlternate, 61: .maskAlternate, 59: .maskControl, 62: .maskControl,
]

final class Input {
    let source = CGEventSource(stateID: .privateState)
    var bounds = CGRect.zero
    private var at = CGPoint.zero
    private var buttons = Set<Int>()
    private var keys = Set<CGKeyCode>()

    private var flags: CGEventFlags {
        keys.reduce(into: CGEventFlags()) { if let f = modifierFlags[$1] { $0.insert(f) } }
    }

    private func place(_ e: Object) {
        guard let x = e["x"] as? Double, let y = e["y"] as? Double, x.isFinite, y.isFinite else { return }
        at = CGPoint(x: bounds.minX + min(max(x, 0), 1) * (bounds.width - 1), y: bounds.minY + min(max(y, 0), 1) * (bounds.height - 1))
    }

    private func mouse(_ type: CGEventType, _ button: Int, clicks: Int = 0) {
        let kind: CGMouseButton = button == 0 ? .left : button == 1 ? .right : .center
        guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: kind) else { return }
        if clicks > 0 { ev.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
        ev.flags = flags
        ev.post(tap: .cghidEventTap)
    }

    private func press(_ button: Int, _ down: Bool, clicks: Int) {
        if down { buttons.insert(button) } else if buttons.remove(button) == nil { return }
        let type: CGEventType = button == 0 ? (down ? .leftMouseDown : .leftMouseUp)
            : button == 1 ? (down ? .rightMouseDown : .rightMouseUp) : (down ? .otherMouseDown : .otherMouseUp)
        mouse(type, button, clicks: clicks)
    }

    private func key(_ code: CGKeyCode, _ down: Bool) {
        if down { keys.insert(code) } else { keys.remove(code) }
        guard let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
        // Arrows and function keys carry flags of their own.
        ev.flags = ev.flags.intersection([.maskNumericPad, .maskSecondaryFn]).union(flags)
        ev.post(tap: .cghidEventTap)
    }

    private func text(_ value: String) {
        var units = [UInt16]()
        func flush() {
            guard !units.isEmpty else { return }
            for down in [true, false] {
                guard let ev = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                ev.flags = []
                ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                ev.post(tap: .cghidEventTap)
            }
            units.removeAll()
        }
        for ch in value {
            if ch == "\n" || ch == "\r\n" {
                flush()
                key(36, true)
                key(36, false)
                continue
            }
            // macOS keeps 20 UTF-16 units per event; never split one character across two.
            let next = Array(String(ch).utf16)
            if units.count + next.count > 20 { flush() }
            units += next
        }
        flush()
    }

    func handle(_ e: Object) {
        let clicks = min(max((e["clicks"] as? Int) ?? 1, 1), 3)
        let button = min(max((e["button"] as? Int) ?? 0, 0), 2)
        switch e["t"] as? String {
        case "move":
            place(e)
            if buttons.contains(0) { mouse(.leftMouseDragged, 0, clicks: 1) }
            else if buttons.contains(1) { mouse(.rightMouseDragged, 1, clicks: 1) }
            else if buttons.contains(2) { mouse(.otherMouseDragged, 2, clicks: 1) }
            else { mouse(.mouseMoved, 0) }
        case "down": place(e); press(button, true, clicks: clicks)
        case "up": place(e); press(button, false, clicks: clicks)
        case "wheel":
            let dx = Int32(min(max((e["dx"] as? Double) ?? 0, -4000), 4000)), dy = Int32(min(max((e["dy"] as? Double) ?? 0, -4000), 4000))
            guard dx != 0 || dy != 0,
                  let ev = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0) else { return }
            ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            ev.flags = flags
            ev.post(tap: .cghidEventTap)
        case "key":
            if let code = (e["code"] as? String).flatMap({ keyCodes[$0] }) { key(code, e["down"] as? Bool == true) }
        case "text":
            if let value = e["text"] as? String { text(String(value.prefix(4000))) }
        case "release": releaseAll()
        default: break
        }
    }

    /// A dropped connection must not leave a button or a modifier held down.
    func releaseAll() {
        for b in buttons { press(b, false, clicks: 1) }
        for k in keys { key(k, false) }
    }
}

// MARK: - Capture and encoding

final class Streamer: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "remote-desktop", qos: .userInteractive)
    let input = Input()
    private var stream: SCStream?
    private var encoder: VTCompressionSession?
    private var displayID: CGDirectDisplayID = 0
    private var maxSize = 2560
    private var fps = 60
    private var bitrate = 8_000_000
    private var window = 3
    private var size = (w: 0, h: 0)
    private var latest: CVPixelBuffer?
    private var fresh = false
    private var seq: UInt32 = 0
    private var acked: UInt32 = 0
    private var skipped = Set<UInt32>()
    private var wantKey = true
    private var lastEncode = DispatchTime.now()
    private var refines = 0
    private var changing = false
    private var failures = 0

    func start(_ o: Object) {
        apply(o)
        let ticker = DispatchSource.makeTimerSource(queue: queue)
        ticker.schedule(deadline: .now() + 0.1, repeating: 0.05)
        ticker.setEventHandler { [self] in refine() }
        ticker.resume()
        self.ticker = ticker
        // Unplugging a monitor or changing its resolution needs a new stream.
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: nil) { [self] _ in
            queue.async { self.reconfigure() }
        }
        reconfigure()
    }
    private var ticker: DispatchSourceTimer?

    private func apply(_ o: Object) {
        if let v = o["display"] as? Int { displayID = CGDirectDisplayID(v) }
        if let v = o["maxSize"] as? Int { maxSize = min(max(v, 640), 3840) }
        if let v = o["fps"] as? Int { fps = min(max(v, 10), 60) }
        if let v = o["bitrate"] as? Int { bitrate = min(max(v, 200_000), 80_000_000) }
        if let v = o["window"] as? Int { window = min(max(v, 1), 20) }
    }

    func command(_ o: Object) {
        switch o["op"] as? String {
        case "ack":
            if let v = o["seq"] as? Int, v <= Int(seq), v > Int(acked) { acked = UInt32(v) }
            settle()
            pump()
        case "rate":
            apply(o)
            if let encoder { setRate(encoder) }
            pump()
        case "configure":
            apply(o)
            reconfigure()
        case "keyframe":
            wantKey = true
            fresh = latest != nil
            pump()
        case "input":
            for e in (o["events"] as? [Object]) ?? [] { input.handle(e) }
        case "clipboard":
            let board = NSPasteboard.general
            if let text = o["text"] as? String {
                board.clearContents()
                board.setString(text, forType: .string)
            }
            let current = o["text"] == nil ? board.string(forType: .string) ?? "" : ""
            emit(["type": "clipboard", "id": o["id"] ?? 0, "text": String(current.prefix(200_000)), "change": board.changeCount])
        default: break
        }
    }

    private func reconfigure() {
        guard !changing else { return }
        changing = true
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first(where: { $0.displayID == self.displayID })
                    ?? content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                    end("no_display", "这台电脑没有可用的显示器")
                }
                let bounds = CGDisplayBounds(display.displayID)
                let mode = CGDisplayCopyDisplayMode(display.displayID)
                let px = CGSize(width: mode?.pixelWidth ?? display.width, height: mode?.pixelHeight ?? display.height)
                let scale = min(1, CGFloat(self.maxSize) / max(px.width, px.height))
                let w = Int(px.width * scale) & ~1, h = Int(px.height * scale) & ~1
                let cfg = SCStreamConfiguration()
                cfg.width = w
                cfg.height = h
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(self.fps))
                cfg.queueDepth = 6
                cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
                cfg.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
                cfg.colorSpaceName = CGColorSpace.sRGB
                // The viewer draws its own pointer, so it moves without waiting for the network.
                cfg.showsCursor = false
                let filter = SCContentFilter(display: display, excludingWindows: [])
                try? await self.stream?.stopCapture()
                let next = SCStream(filter: filter, configuration: cfg, delegate: self)
                try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
                self.queue.sync {
                    self.stream = next
                    self.displayID = display.displayID
                    self.input.bounds = bounds
                    self.latest = nil
                    self.fresh = false
                    self.makeEncoder(w, h)
                }
                try await next.startCapture()
                let names = Dictionary(NSScreen.screens.map { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID ?? 0, $0.localizedName) }, uniquingKeysWith: { a, _ in a })
                let mouse = CGEvent(source: nil)?.location ?? .zero
                emit(["type": "info", "display": Int(display.displayID), "width": Int(bounds.width), "height": Int(bounds.height),
                      "cursor": ["x": Double((mouse.x - bounds.minX) / bounds.width), "y": Double((mouse.y - bounds.minY) / bounds.height)],
                      "displays": content.displays.map { ["id": Int($0.displayID), "name": names[$0.displayID] ?? "", "width": $0.width, "height": $0.height, "main": $0.displayID == CGMainDisplayID()] as Object }])
            } catch {
                end("capture", "无法采集屏幕，请在系统设置「隐私与安全性 → 录屏与系统录音」中允许 hsocial")
            }
            self.queue.async { self.changing = false }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async {
            guard stream === self.stream else { return }
            if (error as NSError).code == SCStreamError.userStopped.rawValue { end("stopped", "已在被控电脑上停止共享屏幕") }
            self.stream = nil
            self.failures += 1
            if self.failures > 5 { end("capture", "屏幕采集反复中断，请稍后重试") }
            self.queue.asyncAfter(deadline: .now() + 0.4) { self.reconfigure() }
        }
    }

    private func makeEncoder(_ w: Int, _ h: Int) {
        if let encoder { VTCompressionSessionInvalidate(encoder) }
        encoder = nil
        size = (w, h)
        wantKey = true
        var made: VTCompressionSession?
        let lowLatency = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
        for spec in [lowLatency, nil] as [CFDictionary?] where made == nil {
            VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h), codecType: kCMVideoCodecType_H264, encoderSpecification: spec,
                                       imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &made)
        }
        guard let made else { end("encoder", "这台电脑无法编码视频") }
        let set = { (k: CFString, v: CFTypeRef) in _ = VTSessionSetProperty(made, key: k, value: v) }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)
        set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel)
        set(kVTCompressionPropertyKey_ExpectedFrameRate, fps as CFNumber)
        // The channel is reliable: key frames are only needed at the start, on request and as a rare safety net.
        set(kVTCompressionPropertyKey_MaxKeyFrameInterval, 36_000 as CFNumber)
        set(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2)
        set(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2)
        set(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2)
        setRate(made)
        VTCompressionSessionPrepareToEncodeFrames(made)
        encoder = made
    }

    private func setRate(_ session: VTCompressionSession) {
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard stream === self.stream, type == .screen, let buffer = CMSampleBufferGetImageBuffer(sample),
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        latest = buffer
        fresh = true
        failures = 0
        refines = 0
        pump()
    }

    /// Encodes the newest picture once the viewer has room for it. Older ones are skipped, never queued.
    private func pump() {
        guard fresh, let latest, let encoder, Int(seq) - Int(acked) < window else { return }
        fresh = false
        encode(latest, encoder)
    }

    /// The last picture of a movement is coarse. Once the screen rests, send it again a few times to sharpen it.
    private func refine() {
        guard !fresh, refines < 4, let latest, let encoder, seq == acked,
              DispatchTime.now().uptimeNanoseconds - lastEncode.uptimeNanoseconds > 120_000_000 else { return }
        refines += 1
        encode(latest, encoder)
    }

    private func encode(_ buffer: CVPixelBuffer, _ encoder: VTCompressionSession) {
        lastEncode = .now()
        seq += 1
        let n = seq, dims = size
        let options = wantKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        wantKey = false
        let pts = CMClockGetTime(CMClockGetHostTimeClock())
        let status = VTCompressionSessionEncodeFrame(encoder, imageBuffer: buffer, presentationTimeStamp: pts, duration: .invalid, frameProperties: options, infoFlagsOut: nil) { status, _, sample in
            guard status == noErr, let sample, let packet = pack(sample, n, dims) else {
                // The encoder leaves out pictures to hold the bitrate. The next one builds on the last that was sent.
                self.queue.async { self.skip(n, broken: status != noErr) }
                return
            }
            emit(1, packet)
        }
        if status != noErr { skip(n, broken: true) }
    }

    private func settle() {
        skipped = skipped.filter { $0 > acked }
        while skipped.remove(acked + 1) != nil { acked += 1 }
    }

    /// A frame that was never sent will never be acknowledged.
    private func skip(_ n: UInt32, broken: Bool) {
        skipped.insert(n)
        settle()
        if broken { wantKey = true }
        fresh = latest != nil
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { self.queue.async { self.pump() } }
    }
}

func pack(_ sample: CMSampleBuffer, _ seq: UInt32, _ size: (w: Int, h: Int)) -> Data? {
    guard let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let key = (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) != true
    var avcC = Data()
    if key {
        guard let format = CMSampleBufferGetFormatDescription(sample),
              let atoms = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any],
              let data = atoms["avcC"] as? Data else { return nil }
        avcC = data
    }
    let length = CMBlockBufferGetDataLength(block)
    var out = Data(capacity: length + avcC.count + 11)
    out.append(key ? 1 : 0)
    withUnsafeBytes(of: seq.bigEndian) { out.append(contentsOf: $0) }
    for v in [size.w, size.h, avcC.count] { withUnsafeBytes(of: UInt16(v).bigEndian) { out.append(contentsOf: $0) } }
    out.append(avcC)
    let start = out.count
    out.count += length
    let copied = out.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: $0.baseAddress! + start) }
    return copied == noErr ? out : nil
}

// MARK: - Main

signal(SIGPIPE, SIG_IGN)
let streamer = Streamer()
var assertion: IOPMAssertionID = 0

Thread {
    var started = false
    while let line = readLine(strippingNewline: true) {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? Object else { continue }
        if started { streamer.queue.async { streamer.command(o) }; continue }
        guard o["op"] as? String == "start" else { continue }
        started = true
        // Without both, macOS would show a blank screen or silently ignore the mouse.
        guard CGPreflightScreenCaptureAccess() else {
            end("screen_permission", "请在被控电脑的系统设置「隐私与安全性 → 录屏与系统录音」中允许 hsocial")
        }
        guard AXIsProcessTrusted() else {
            end("input_permission", "请在被控电脑的系统设置「隐私与安全性 → 辅助功能（macOS 27 为设备控制和数据访问）」中允许 hsocial")
        }
        IOPMAssertionDeclareUserActivity("hsocial remote desktop" as CFString, kIOPMUserActiveRemote, &assertion)
        var awake: IOPMAssertionID = 0
        IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), "hsocial remote desktop" as CFString, &awake)
        streamer.queue.async { streamer.start(o) }
    }
    streamer.queue.sync { streamer.input.releaseAll() }
    exit(0)
}.start()

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
