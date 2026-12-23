import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ScreenCaptureKit
import Vision

// Regular desktop apps are controllable once explicitly leased by the user.
// Password managers, macOS security prompts, and hsocial's own approval UI are always excluded.
let blockedBundlePrefixes: [String] = [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.apple.SecurityAgent",
    "com.apple.Authorization",
    "com.apple.LocalAuthentication",
    "com.apple.coreautha",
    "com.1password",
    "com.agilebits",
    "com.bitwarden",
    "com.lastpass",
    "com.dashlane",
    "org.keepassxc",
    "studio.honesttai.hsocial",
]

typealias Object = [String: Any]

enum RequestExit: Error {
    case response(Object)
}

let isDaemonMode = CommandLine.arguments.contains("--daemon")
/// Magic tag stamped onto synthetic CGEvents so our input-lock tap never blocks Agent input.
let agentEventTag: Int64 = 0x4853_4F43

// Keep total execution safely inside the bridge's 15s timeout (reset per request in --daemon mode).
var processDeadline = Date().addingTimeInterval(11.5)
let systemWideAX = AXUIElementCreateSystemWide()
AXUIElementSetMessagingTimeout(systemWideAX, 0.4)

func remainingSeconds() -> Double {
    max(0.0, processDeadline.timeIntervalSinceNow)
}

// MARK: - Cleanup & Signal Safety (restore borrowed focus/cursor/window & release mouse on fail/SIGTERM)

struct BorrowRestoreState {
    let prevAppPid: pid_t?
    let prevMouse: CGPoint?
    let targetPid: pid_t
    let unminimizedWindow: AXUIElement?
}

let cleanupLock = NSLock()
/// Held for a whole cleanup, so a signal never exits while the main thread is halfway through restoring.
let restoreLock = NSLock()
var cancelled = false
/// Releases the mouse button or key that is currently down.
var heldRelease: CGEvent? = nil
var pendingBorrowRestore: BorrowRestoreState? = nil
/// Ends the quiet focus this step gave a window, if the step is stopped or fails halfway.
var pendingQuietBlur: (() -> Void)? = nil

/// A window that was moved a little so an edge of it can be seen. See "Quiet Peek".
struct Peek {
    let pid: Int32
    let window: AXUIElement
    let home: CGRect
    let at: CGRect
}
let peekLock = NSLock()
var peeks: [CGWindowID: Peek] = [:]

/// Runs a step that reaches the user's screen or input, unless the process was told to stop. After that
/// the main thread only waits for the signal handler to exit: nothing may land in the restored app.
/// The block must not call `fail` or `finish`, which take the same lock.
func unlessCancelled(_ block: () -> Void) {
    cleanupLock.lock()
    if cancelled {
        cleanupLock.unlock()
        while true { sleep(1) }
    }
    block()
    cleanupLock.unlock()
}

/// Posts real input. `release` undoes a press if the process is stopped before the matching up event.
func postInput(_ ev: CGEvent, release: CGEvent? = nil) {
    ev.setIntegerValueField(.eventSourceUserData, value: agentEventTag)
    release?.setIntegerValueField(.eventSourceUserData, value: agentEventTag)
    unlessCancelled {
        ev.post(tap: .cghidEventTap)
        heldRelease = release
    }
}

func registerBorrowRestore(_ state: BorrowRestoreState) {
    unlessCancelled { pendingBorrowRestore = state }
}

func userIdleSeconds() -> Double {
    guard let anyInput = CGEventType(rawValue: ~0) else { return 0 }
    // Use .hidSystemState so our own injected .privateState events never count as human activity.
    return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
}

func currentMousePosition() -> CGPoint? {
    CGEvent(source: nil)?.location
}

func onScreenWindows() -> [[String: Any]] {
    (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
        .filter { (($0[kCGWindowAlpha as String] as? Double) ?? 1) > 0.01 }
}

func attribute(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success else { return nil }
    return value
}

/// Live frontmost application PID queried directly from AX/WindowServer (never relies on stale RunLoop NSRunningApplication cache).
func liveFrontPid() -> pid_t? {
    if let el = attribute(systemWideAX, kAXFocusedApplicationAttribute),
       CFGetTypeID(el) == AXUIElementGetTypeID() {
        var focused: pid_t = 0
        if AXUIElementGetPid(el as! AXUIElement, &focused) == .success, focused > 0 {
            return focused
        }
    }
    if let front = NSWorkspace.shared.frontmostApplication, !front.isTerminated {
        return front.processIdentifier
    }
    if let top = onScreenWindows().first(where: { ($0[kCGWindowLayer as String] as? Int) == 0 }),
       let owner = top[kCGWindowOwnerPID as String] as? Int32, owner > 0 {
        return owner
    }
    return nil
}

@discardableResult
func restoreFrontApp(pid prevPid: pid_t) -> Bool {
    guard prevPid > 0, let prevApp = NSRunningApplication(processIdentifier: prevPid), !prevApp.isTerminated else {
        return false
    }
    if liveFrontPid() == prevPid { return true }
    prevApp.activate()
    for _ in 0..<8 {
        usleep(30_000)
        if liveFrontPid() == prevPid { return true }
    }
    return liveFrontPid() == prevPid
}

@discardableResult
func runCleanup(fromSignal: Bool) -> Bool {
    restoreLock.lock()
    defer { restoreLock.unlock() }
    cleanupLock.lock()
    if fromSignal { cancelled = true }
    let held = heldRelease
    heldRelease = nil
    let restore = pendingBorrowRestore
    pendingBorrowRestore = nil
    let quietBlur = pendingQuietBlur
    pendingQuietBlur = nil
    cleanupLock.unlock()

    // Never leave a mouse button or key down.
    held?.post(tap: .cghidEventTap)
    // Still set here only when the step was stopped or failed: a finished one keeps its focus for the next.
    quietBlur?()

    guard let r = restore else { return true }
    // The user already moved to another app: leave their focus and cursor alone.
    let userMovedOn = fromSignal && liveFrontPid() != r.targetPid
    if let win = r.unminimizedWindow {
        AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    }
    if userMovedOn { return true }
    if let pm = r.prevMouse, !fromSignal || userIdleSeconds() >= 0.5 {
        CGWarpMouseCursorPosition(pm)
    }
    if let prevPid = r.prevAppPid, prevPid != r.targetPid {
        return restoreFrontApp(pid: prevPid)
    }
    return true
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let signalQueue = DispatchQueue.global(qos: .userInteractive)
let termSignalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
termSignalSource.setEventHandler {
    TargetInputShield.shared.unlockSync()
    _ = runCleanup(fromSignal: true)
    endPeeks()
    Darwin._exit(0)
}
termSignalSource.resume()
let intSignalSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
intSignalSource.setEventHandler {
    TargetInputShield.shared.unlockSync()
    _ = runCleanup(fromSignal: true)
    endPeeks()
    Darwin._exit(0)
}
intSignalSource.resume()

func finish(_ data: Object) throws -> Never {
    unlessCancelled {}
    throw RequestExit.response(data)
}

/// What already happened before a failure, so the caller doesn't do it twice.
var doneSoFar = ""

func fail(_ message: String) throws -> Never { try finish(["error": message + doneSoFar]) }

// MARK: - App & AX Helpers

func isBlockedBundle(_ bundle: String) -> Bool {
    let lower = bundle.lowercased()
    return blockedBundlePrefixes.contains { lower == $0.lowercased() || lower.hasPrefix($0.lowercased() + ".") }
}

func applicationInfo(_ app: NSRunningApplication, front: pid_t? = liveFrontPid()) -> Object? {
    guard app.activationPolicy != .prohibited,
          let bundle = app.bundleIdentifier,
          !isBlockedBundle(bundle),
          !app.isTerminated,
          let time = app.launchDate?.timeIntervalSince1970 else { return nil }
    return [
        "pid": Int(app.processIdentifier),
        "bundle": bundle,
        "name": app.localizedName ?? bundle,
        "launch": time,
        "active": front == app.processIdentifier,
    ]
}

func label(_ el: AXUIElement, _ key: String, maxLen: Int = 120) -> String {
    String(((attribute(el, key) as? String) ?? "").prefix(maxLen))
}

func text(_ el: AXUIElement) -> String {
    for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute] {
        let result = label(el, key)
        if !result.isEmpty { return result }
    }
    return ""
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let posRef = attribute(el, kAXPositionAttribute),
          let sizeRef = attribute(el, kAXSizeAttribute),
          CFGetTypeID(posRef) == AXValueGetTypeID(),
          CFGetTypeID(sizeRef) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(posRef as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sizeRef as! AXValue, .cgSize, &sz),
          sz.width > 0, sz.height > 0 else { return nil }
    return CGRect(origin: pt, size: sz)
}

func isMinimized(_ window: AXUIElement) -> Bool {
    (attribute(window, kAXMinimizedAttribute) as? Bool) ?? false
}

func isTargetFocusedWindow(root: AXUIElement, window: AXUIElement) -> Bool {
    if let fw = attribute(root, kAXFocusedWindowAttribute), CFGetTypeID(fw) == AXUIElementGetTypeID() {
        return CFEqual(fw, window)
    }
    if let mw = attribute(root, kAXMainWindowAttribute), CFGetTypeID(mw) == AXUIElementGetTypeID() {
        return CFEqual(mw, window)
    }
    return false
}

/// Whether keys sent to the app reach this window. An app whose only window it is may report a sheet
/// or nothing as focused; an unreadable window list never counts as "only one".
func keyboardReachesWindow(root: AXUIElement, window: AXUIElement, hasPopup: Bool = false) -> Bool {
    if isMinimized(window) { return false }
    if isTargetFocusedWindow(root: root, window: window) { return true }
    if hasPopup,
       let mw = attribute(root, kAXMainWindowAttribute),
       CFGetTypeID(mw) == AXUIElementGetTypeID(),
       CFEqual(mw, window) {
        return true
    }
    guard let list = attribute(root, kAXWindowsAttribute) as? [AXUIElement], list.count == 1 else { return false }
    return CFEqual(list[0], window)
}

struct PopupWindow {
    let wid: CGWindowID
    let layer: Int
    let rect: CGRect
}

func windowBounds(_ wid: CGWindowID) -> CGRect? {
    for info in onScreenWindows() {
        guard (info[kCGWindowNumber as String] as? UInt32) == wid,
              let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              rect.width > 0, rect.height > 0 else { continue }
        return rect
    }
    return nil
}

/// Same-app transient popups (context menus, @-mention pickers, dropdowns, popovers) sitting above `mainWid`.
/// Strictly scoped to `pid` and `layer > 0` so other apps and other normal document windows never bleed in.
func samePidPopups(pid: Int32, mainWid: CGWindowID, mainRect: CGRect) -> [PopupWindow] {
    let list = onScreenWindows()
    guard let mainIdx = list.firstIndex(where: { ($0[kCGWindowNumber as String] as? UInt32) == mainWid }) else {
        return []
    }
    var out: [PopupWindow] = []
    for info in list[..<mainIdx] {
        guard let owner = info[kCGWindowOwnerPID as String] as? Int32, owner == pid,
              let num = info[kCGWindowNumber as String] as? UInt32, num != mainWid,
              let layer = info[kCGWindowLayer as String] as? Int, layer > 0, layer <= 105,
              let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              rect.width >= 10, rect.height >= 10,
              rect.intersects(mainRect) else { continue }
        // Ignore menu bar status icons anchored at the top edge of the screen.
        if layer == 25 && rect.minY <= 2 && rect.height <= 40 { continue }
        out.append(PopupWindow(wid: CGWindowID(num), layer: layer, rect: rect))
    }
    return out
}

func popupSignature(pid: Int32, mainWid: CGWindowID?, mainRect: CGRect?) -> [String] {
    guard let wid = mainWid, let rect = mainRect else { return [] }
    return samePidPopups(pid: pid, mainWid: wid, mainRect: rect).prefix(8).map {
        "\($0.wid):\(Int($0.rect.minX.rounded())),\(Int($0.rect.minY.rounded())),\(Int($0.rect.width.rounded()))x\(Int($0.rect.height.rounded()))"
    }
}

func pointerTarget(pid: Int32, mainWid: CGWindowID, mainRect: CGRect, at pt: CGPoint) -> (wid: CGWindowID, origin: CGPoint, isPopup: Bool) {
    if let hit = samePidPopups(pid: pid, mainWid: mainWid, mainRect: mainRect).first(where: { $0.rect.contains(pt) }) {
        return (hit.wid, hit.rect.origin, true)
    }
    return (mainWid, mainRect.origin, false)
}

func matchCGWindowID(pid: Int32, axRect: CGRect?, title: String, onScreenOnly: Bool = true) -> CGWindowID? {
    let options: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.optionAll, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var bestID: CGWindowID? = nil
    var bestScore = -1.0
    for info in rawList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
              let num = info[kCGWindowNumber as String] as? UInt32 else { continue }
        var score = 1.0
        let winName = (info[kCGWindowName as String] as? String) ?? ""
        if !title.isEmpty && winName == title { score += 10.0 }
        if let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
           let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) {
            if bounds.width < 1 || bounds.height < 1 { continue }
            if let rect = axRect {
                let dx = abs(bounds.origin.x - rect.origin.x)
                let dy = abs(bounds.origin.y - rect.origin.y)
                let dw = abs(bounds.size.width - rect.size.width)
                let dh = abs(bounds.size.height - rect.size.height)
                let dist = dx + dy + dw + dh
                score += max(0.0, 20.0 - dist / 20.0)
            }
        }
        if score > bestScore {
            bestScore = score
            bestID = CGWindowID(num)
        }
    }
    if bestID == nil && onScreenOnly {
        return matchCGWindowID(pid: pid, axRect: axRect, title: title, onScreenOnly: false)
    }
    return bestID
}

// MARK: - Window Capture & Visual Verification

/// Listing shareable windows is the slow half of a capture, so one run looks its window up once.
var shareableWindow: (id: CGWindowID, window: Any)? = nil

/// macOS serves one capturing process of an app at a time: two at once block each other for many seconds,
/// and the live preview runs beside the agent's steps. Acquire the lock lazily per request and release it
/// as soon as the request finishes so a persistent `--daemon` never blocks live preview between steps.
let captureLockFd: Int32 = open(NSTemporaryDirectory() + "hsocial-window-capture.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
var requestCaptureHeld = false

func acquireCaptureTurn() -> Bool {
    if requestCaptureHeld { return true }
    guard captureLockFd >= 0 else { return true }
    let giveUp = Date().addingTimeInterval(min(3.0, remainingSeconds() - 1.0))
    while flock(captureLockFd, LOCK_EX | LOCK_NB) != 0 {
        if Date() >= giveUp { return false }
        usleep(10_000)
    }
    requestCaptureHeld = true
    return true
}

func releaseCaptureTurn() {
    guard requestCaptureHeld, captureLockFd >= 0 else { return }
    _ = flock(captureLockFd, LOCK_UN)
    requestCaptureHeld = false
}

typealias WindowImageFn = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
/// Roughly ten times faster than ScreenCaptureKit for a single picture, but gone from newer SDKs.
let windowImage = systemFunction("CGWindowListCreateImage", WindowImageFn.self)

func scaled(_ img: CGImage, maxDim: CGFloat) -> CGImage {
    let scale = maxDim / CGFloat(max(img.width, img.height))
    guard scale < 1 else { return img }
    let w = max(1, Int((CGFloat(img.width) * scale).rounded())), h = max(1, Int((CGFloat(img.height) * scale).rounded()))
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return img }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage() ?? img
}

func captureSingleWindow(_ wid: CGWindowID, budget: Double) -> CGImage? {
    guard budget > 0.1 else { return nil }
    var captured: CGImage? = nil
    let sem = DispatchSemaphore(value: 0)
    if let windowImage {
        DispatchQueue.global(qos: .userInitiated).async {
            // Only this window (8), without its shadow (1), one pixel per point (16).
            captured = windowImage(.null, 8, wid, 1 | 16)?.takeRetainedValue()
            sem.signal()
        }
    } else if #available(macOS 14.0, *) {
        Task.detached {
            defer { sem.signal() }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let target = content.windows.first(where: { $0.windowID == wid }) else { return }
                let cfg = SCStreamConfiguration()
                cfg.width = max(1, Int(target.frame.width.rounded()))
                cfg.height = max(1, Int(target.frame.height.rounded()))
                cfg.showsCursor = false
                captured = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: target), configuration: cfg)
            } catch {}
        }
    } else {
        return nil
    }
    // After a timeout the other thread may still be writing: use nothing it touched.
    guard sem.wait(timeout: .now() + budget) == .success, let img = captured, img.width > 1 else { return nil }
    return img
}

func captureWindowImage(pid: Int32, axRect: CGRect?, title: String, maxDim: CGFloat = 1280) -> CGImage? {
    guard CGPreflightScreenCaptureAccess(), acquireCaptureTurn() else { return nil }
    let budget = min(2.0, remainingSeconds() - 0.3)
    guard budget > 0.2, let wid = matchCGWindowID(pid: pid, axRect: axRect, title: title) else { return nil }
    guard let base = captureSingleWindow(wid, budget: budget) else { return nil }
    let mainRect = windowBounds(wid) ?? axRect
    let popups = mainRect.map { samePidPopups(pid: pid, mainWid: wid, mainRect: $0) } ?? []
    if popups.isEmpty {
        return scaled(base, maxDim: maxDim)
    }
    guard let rect = mainRect, rect.width > 0, rect.height > 0,
          let ctx = CGContext(
              data: nil,
              width: base.width,
              height: base.height,
              bitsPerComponent: 8,
              bytesPerRow: 0,
              space: CGColorSpaceCreateDeviceRGB(),
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return scaled(base, maxDim: maxDim)
    }
    ctx.draw(base, in: CGRect(x: 0, y: 0, width: base.width, height: base.height))
    let sx = CGFloat(base.width) / rect.width
    let sy = CGFloat(base.height) / rect.height
    // Paint same-PID popups back-to-front so submenus render cleanly above parent menus.
    for p in popups.prefix(8).reversed() {
        let pBudget = min(0.45, remainingSeconds() - 0.3)
        guard pBudget > 0.1, let pimg = captureSingleWindow(p.wid, budget: pBudget) else { continue }
        let dx = (p.rect.minX - rect.minX) * sx
        let dyTop = (p.rect.minY - rect.minY) * sy
        let pw = p.rect.width * sx
        let ph = p.rect.height * sy
        let dy = CGFloat(base.height) - dyTop - ph
        ctx.draw(pimg, in: CGRect(x: dx, y: dy, width: pw, height: ph))
    }
    return scaled(ctx.makeImage() ?? base, maxDim: maxDim)
}

func jpegBase64(_ img: CGImage, quality: Double) -> String? {
    NSBitmapImageRep(cgImage: img).representation(using: .jpeg, properties: [.compressionFactor: quality])?.base64EncodedString()
}

func captureWindowJpeg(pid: Int32, axRect: CGRect?, title: String, maxDim: CGFloat = 1280, quality: Double = 0.72) -> (String, Int, Int, Int, Int)? {
    guard let img = captureWindowImage(pid: pid, axRect: axRect, title: title, maxDim: maxDim) else { return nil }
    guard let jpeg = jpegBase64(img, quality: quality) else { return nil }
    let logicalW = Int((axRect?.width ?? CGFloat(img.width)).rounded())
    let logicalH = Int((axRect?.height ?? CGFloat(img.height)).rounded())
    return (jpeg, logicalW, logicalH, img.width, img.height)
}

struct VisualSample {
    let full: [UInt8]
    let local: [UInt8]?
    let popups: [String]
}

func rasterizeGray(_ img: CGImage, width: Int, height: Int) -> [UInt8]? {
    var bytes = [UInt8](repeating: 0, count: width * height)
    guard let ctx = CGContext(
        data: &bytes,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width,
        space: CGColorSpaceCreateDeviceGray(),
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else { return nil }
    ctx.interpolationQuality = .low
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: width, height: height))
    return bytes
}

/// The whole picture scaled down, plus the area around a click at full size: a text cursor or a
/// check mark is too small to survive scaling.
func sampleVisual(_ img: CGImage, axRect: CGRect?, localPoint: CGPoint?, popups: [String] = []) -> VisualSample? {
    guard let full = rasterizeGray(img, width: 256, height: 256) else { return nil }
    var local: [UInt8]? = nil
    if let pt = localPoint, let rect = axRect, rect.width > 1, rect.height > 1 {
        let iw = CGFloat(img.width), ih = CGFloat(img.height)
        let cx = max(0.0, min(1.0, (pt.x - rect.origin.x) / rect.width)) * iw
        let cy = max(0.0, min(1.0, (pt.y - rect.origin.y) / rect.height)) * ih
        let pw = min(iw, 320), ph = min(ih, 160)
        let crop = CGRect(x: max(0, min(iw - pw, cx - pw / 2)), y: max(0, min(ih - ph, cy - ph / 2)), width: pw, height: ph).integral
        if let cropped = img.cropping(to: crop) {
            local = rasterizeGray(cropped, width: cropped.width, height: cropped.height)
        }
    }
    return VisualSample(full: full, local: local, popups: popups)
}

func samplesDiffer(_ a: VisualSample, _ b: VisualSample) -> Bool {
    if a.popups != b.popups { return true }
    if let la = a.local, let lb = b.local, la.count == lb.count {
        var localChanged = 0
        for i in 0..<la.count where abs(Int(la[i]) - Int(lb[i])) > 10 {
            localChanged += 1
            if localChanged >= 5 { return true }
        }
    }
    guard a.full.count == b.full.count else { return true }
    var fullChanged = 0
    for i in 0..<a.full.count where abs(Int(a.full[i]) - Int(b.full[i])) > 12 {
        fullChanged += 1
        if fullChanged >= 6 { return true }
    }
    return false
}

// MARK: - Safety Guards & Front Verification

// Input events go to whatever is on top when using HID taps. Check that first, so a click or
// key can never land in a system prompt, a password manager, or hsocial's own approval buttons.
let authOwners: Set<String> = ["SecurityAgent", "coreautha", "coreauthd", "universalAccessAuthWarn", "LocalAuthenticationRemoteService"]

func requireNoAuthPrompt() throws {
    let list = onScreenWindows()
    if list.contains(where: { authOwners.contains(($0[kCGWindowOwnerName as String] as? String) ?? "") }) {
        try fail("系统正在请求授权，请由用户处理")
    }
}

func isPointClear(_ pt: CGPoint, pid: Int32) -> Bool {
    for info in onScreenWindows() {
        guard let owner = info[kCGWindowOwnerPID as String] as? Int32,
              let raw = info[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.contains(pt) else { continue }
        if owner == pid { return true }
        let bundle = NSRunningApplication(processIdentifier: owner)?.bundleIdentifier ?? ""
        if isBlockedBundle(bundle) { return false }
        if (info[kCGWindowLayer as String] as? Int) == 0 { return false }
    }
    return true
}

/// The window's frame and the frames of the windows that hide what lies beneath them. Nil when it is not on
/// screen at all: minimized, hidden or on another desktop.
func stacking(_ wid: CGWindowID) -> (rect: CGRect, above: [CGRect])? {
    func bounds(_ info: [String: Any]) -> CGRect? {
        (info[kCGWindowBounds as String] as? [String: Any]).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
    }
    let list = onScreenWindows()
    guard let at = list.firstIndex(where: { ($0[kCGWindowNumber as String] as? UInt32) == wid }), let rect = bounds(list[at]) else { return nil }
    let above = list[..<at].filter {
        ($0[kCGWindowLayer as String] as? Int) == 0 && (($0[kCGWindowAlpha as String] as? Double) ?? 1) > 0.99
    }
    return (rect, above.compactMap(bounds))
}

func displayFrames() -> [CGRect] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(16, &ids, &count) == .success, count > 0 else { return [CGDisplayBounds(CGMainDisplayID())] }
    return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
}

/// With a Space for each display, macOS draws a window only on the display that holds most of it.
let oneDisplayPerWindow = NSScreen.screensHaveSeparateSpaces

/// Whether at least one row or column of pixels of `rect` is on a display with nothing of `above` over it.
func shows(_ rect: CGRect, above: [CGRect], on displays: [CGRect]) -> Bool {
    func solid(_ r: CGRect) -> Bool { !r.isNull && r.width >= 1 && r.height >= 1 }
    var open = displays.map { $0.intersection(rect) }.filter(solid)
    if oneDisplayPerWindow, let most = open.max(by: { $0.width * $0.height < $1.width * $1.height }) { open = [most] }
    for cover in above {
        open = open.flatMap { part -> [CGRect] in
            let hit = part.intersection(cover)
            guard solid(hit) else { return [part] }
            return [
                CGRect(x: part.minX, y: part.minY, width: part.width, height: hit.minY - part.minY),
                CGRect(x: part.minX, y: hit.maxY, width: part.width, height: part.maxY - hit.maxY),
                CGRect(x: part.minX, y: hit.minY, width: hit.minX - part.minX, height: hit.height),
                CGRect(x: hit.maxX, y: hit.minY, width: part.maxX - hit.maxX, height: hit.height),
            ].filter(solid)
        }
    }
    return !open.isEmpty
}

/// Whether other windows hide this one completely. Many apps stop drawing then, so a picture can be older
/// than what already happened in the window.
func isFullyCovered(_ wid: CGWindowID) -> Bool {
    guard let now = stacking(wid) else { return true }
    return !shows(now.rect, above: now.above, on: displayFrames())
}

// MARK: - Quiet Peek
//
// macOS tells an app when nothing of its window can be seen. Many apps (Chromium, and Qt 5 ones such as
// WeChat) then stop drawing: pictures are old, and a click that worked looks like it did nothing. One free row
// of pixels keeps them drawing. So a hidden window is moved just far enough for an edge to show, and put back
// when the agent is done. The order of the windows, the user's focus and their mouse are left alone.

func placeWindow(_ window: AXUIElement, _ frame: CGRect, withSize: Bool = false) {
    var origin = frame.origin, size = frame.size
    if let value = AXValueCreate(.cgPoint, &origin) { AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value) }
    if withSize, let value = AXValueCreate(.cgSize, &size) { AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, value) }
}

func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) < 3 && abs(a.minY - b.minY) < 3 && abs(a.width - b.width) < 3 && abs(a.height - b.height) < 3
}

/// Puts windows back, except those the user has moved or resized since. With `keepMenus`, a window with an open
/// menu stays for now: the menu would not move along, and the next click would land beside it.
func endPeeks(pid: Int32? = nil, keepMenus: Bool = false) {
    peekLock.lock()
    let ended = peeks.filter { wid, peek in
        (pid == nil || peek.pid == pid) && !(keepMenus && !samePidPopups(pid: peek.pid, mainWid: wid, mainRect: peek.at).isEmpty)
    }
    for wid in ended.keys { peeks[wid] = nil }
    peekLock.unlock()
    for peek in ended.values {
        guard let now = axFrame(peek.window), sameFrame(now, peek.at) else { continue }
        placeWindow(peek.window, peek.home, withSize: now.size != peek.home.size)
    }
}

/// The nearest place where an edge of the window is free, or nil when windows fill every display.
func peekFrame(_ home: CGRect, above: [CGRect], on displays: [CGRect]) -> CGRect? {
    let edge: CGFloat = 2
    let moves = above.flatMap { cover in
        [
            CGVector(dx: 0, dy: cover.maxY + edge - home.maxY),
            CGVector(dx: cover.maxX + edge - home.maxX, dy: 0),
            CGVector(dx: cover.minX - edge - home.minX, dy: 0),
        ]
    }
    return moves
        .sorted { hypot($0.dx, $0.dy) < hypot($1.dx, $1.dy) }
        .map { home.offsetBy(dx: $0.dx, dy: $0.dy) }
        .first { shows($0, above: above, on: displays) }
}

/// Makes sure the app draws this window while the agent works in it. True when it has only just come into
/// view, so what it shows is about to be redrawn.
@discardableResult
func keepDrawing(_ window: AXUIElement, pid: Int32, title: String) -> Bool {
    guard !isMinimized(window), let frame = axFrame(window),
          let wid = matchCGWindowID(pid: pid, axRect: frame, title: title) else { return false }
    peekLock.lock()
    let known = peeks[wid]
    peekLock.unlock()
    // The user brought it forward: it draws anyway, and belongs where they left it.
    if liveFrontPid() == pid {
        if known != nil { endPeeks(pid: pid) }
        return false
    }
    let displays = displayFrames()
    guard let now = stacking(wid), !shows(now.rect, above: now.above, on: displays) else { return false }
    // An open menu or picker stays where it opened. Moving the window beneath it would send clicks to the wrong item.
    guard samePidPopups(pid: pid, mainWid: wid, mainRect: now.rect).isEmpty else { return false }
    let home = known.flatMap { sameFrame($0.at, frame) ? $0.home : nil } ?? frame
    guard let target = peekFrame(home, above: now.above, on: displays) else { return false }
    func remember(_ at: CGRect) {
        peekLock.lock()
        peeks[wid] = Peek(pid: pid, window: window, home: home, at: at)
        peekLock.unlock()
    }
    unlessCancelled {
        remember(target)
        placeWindow(window, target)
    }
    let giveUp = Date().addingTimeInterval(0.3)
    while isFullyCovered(wid) && Date() < giveUp { usleep(15_000) }
    // An app may not go exactly where it was asked to.
    if let at = axFrame(window) { remember(at) }
    if isFullyCovered(wid) {
        endPeeks(pid: pid)
        return false
    }
    // Long enough for the app to hear about it and draw.
    usleep(80_000)
    return true
}

func requireFront(_ app: NSRunningApplication, _ root: AXUIElement, _ window: AXUIElement) throws {
    let pid = app.processIdentifier
    unlessCancelled {
        if isMinimized(window) {
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        app.activate()
        AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
    for _ in 0..<26 {
        if remainingSeconds() < 0.4 { break }
        usleep(50_000)
        let list = onScreenWindows()
        if list.contains(where: { authOwners.contains(($0[kCGWindowOwnerName as String] as? String) ?? "") }) {
            try fail("系统正在请求授权，请由用户处理")
        }
        guard !isMinimized(window) else { continue }
        let top = list.first { ($0[kCGWindowLayer as String] as? Int) == 0 }
        let frontMatchesPid = (top?[kCGWindowOwnerPID as String] as? Int32) == pid || liveFrontPid() == pid
        if frontMatchesPid {
            if keyboardReachesWindow(root: root, window: window) { return }
            unlessCancelled {
                AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            }
        }
    }
    try fail("无法把目标窗口切到最前面，请稍后重试")
}

func requireClear(_ pt: CGPoint, pid: Int32) throws {
    for info in onScreenWindows() {
        guard let owner = info[kCGWindowOwnerPID as String] as? Int32,
              let raw = info[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.contains(pt) else { continue }
        if owner == pid { return }
        let bundle = NSRunningApplication(processIdentifier: owner)?.bundleIdentifier ?? ""
        if isBlockedBundle(bundle) { try fail("这个位置被受保护的窗口挡住，不能点击") }
        if (info[kCGWindowLayer as String] as? Int) == 0 { try fail("这个位置被其他窗口挡住，请重新截图后再试") }
    }
}

// An agent never types into a password field. The user, working through the panel, may.
func passwordFocused(_ root: AXUIElement) -> Bool {
    guard let el = attribute(root, kAXFocusedUIElementAttribute),
          CFGetTypeID(el) == AXUIElementGetTypeID() else { return false }
    return label(el as! AXUIElement, kAXSubroleAttribute) == "AXSecureTextField"
}

func requireNotPassword(_ root: AXUIElement, agent: Bool) throws {
    if agent && passwordFocused(root) { try fail("这是密码框，请由用户输入") }
}

// MARK: - Foreground & Background Event Posting

func postClick(at pt: CGPoint, button: String, clicks: Int) {
    let isRight = button == "right"
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let mouseBtn: CGMouseButton = isRight ? .right : .left
    let count = max(1, min(3, clicks))
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        postInput(move)
    }
    usleep(20_000)
    for c in 1...count {
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn),
           let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn) {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            postInput(down, release: up)
            usleep(25_000)
            postInput(up)
            if c < count { usleep(40_000) }
        }
    }
}

func postDrag(from start: CGPoint, to end: CGPoint) {
    func up(at pt: CGPoint) -> CGEvent? {
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    }
    guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
          let release = up(at: start), let last = up(at: end) else { return }
    postInput(down, release: release)
    usleep(30_000)
    let steps = 10
    for s in 1...steps {
        let t = CGFloat(s) / CGFloat(steps)
        let cur = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        if let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left) {
            postInput(drag, release: up(at: cur) ?? release)
        }
        usleep(12_000)
    }
    postInput(last)
}

func postScroll(at pt: CGPoint, deltaY: Int32, deltaX: Int32) {
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        postInput(move)
    }
    usleep(15_000)
    if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -deltaY, wheel2: -deltaX, wheel3: 0) {
        ev.location = pt
        postInput(ev)
    }
}

let keyCodeMap: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49,
    "backspace": 51, "delete": 51, "forwarddelete": 117, "escape": 53, "esc": 53,
    "arrowleft": 123, "left": 123, "arrowright": 124, "right": 124,
    "arrowdown": 125, "down": 125, "arrowup": 126, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
    "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
]

// MARK: - Quiet Focus
//
// Many apps (WeChat, Qt and Chromium based ones) drop input while they think they are inactive, and a
// targeted mouse event without a position inside the window never reaches a view at all. macOS has no
// public call for either, so these are looked up at run time; without them the older paths are used.

typealias PostEventRecordFn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32
typealias ProcessForPidFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
typealias SetWindowLocationFn = @convention(c) (CGEvent, CGPoint) -> Void

let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
func systemFunction<T>(_ name: String, _ type: T.Type) -> T? {
    (dlsym(skyLight, name) ?? dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)).map { unsafeBitCast($0, to: type) }
}
let postEventRecord = systemFunction("SLPSPostEventRecordTo", PostEventRecordFn.self)
let processForPid = systemFunction("GetProcessForPID", ProcessForPidFn.self)
let setWindowLocation = systemFunction("CGEventSetWindowLocation", SetWindowLocationFn.self)
let quietFocusAvailable = postEventRecord != nil && processForPid != nil && setWindowLocation != nil

@discardableResult
func postWindowRecord(pid: Int32, wid: CGWindowID, _ fields: [Int: UInt8], anywhere: Bool = false) -> Bool {
    guard let postEventRecord, let processForPid else { return false }
    var psn: [UInt32] = [0, 0]
    guard psn.withUnsafeMutableBytes({ processForPid(pid, $0.baseAddress!) }) == 0 else { return false }
    var record = [UInt8](repeating: 0, count: 0xf8)
    record[0x04] = 0xf8
    withUnsafeBytes(of: wid) { for i in 0..<4 { record[0x3c + i] = $0[i] } }
    if anywhere { for i in 0x20..<0x30 { record[i] = 0xff } }
    for (at, value) in fields { record[at] = value }
    return psn.withUnsafeBytes { postEventRecord($0.baseAddress!, record) } == 0
}

/// Tells one app that it is active or no longer active. The app in front, its focus and the user's
/// keyboard stay exactly where they are.
@discardableResult
func postQuietActive(pid: Int32, wid: CGWindowID, _ on: Bool) -> Bool {
    postWindowRecord(pid: pid, wid: wid, [0x08: 0x0d, 0x8a: on ? 1 : 2])
}

/// Makes the window take keys. Without it the first click would only "wake" the window and be lost.
func postQuietKeyWindow(pid: Int32, wid: CGWindowID) {
    for step in [1, 2] as [UInt8] { postWindowRecord(pid: pid, wid: wid, [0x08: step, 0x3a: 0x10], anywhere: true) }
}

/// What the app itself believes, which a quiet focus changes and `liveFrontPid` does not.
func believesActive(_ root: AXUIElement) -> Bool {
    (attribute(root, kAXFrontmostAttribute) as? Bool) ?? false
}

/// Aims an event at one window. `origin` is that window's top left corner on screen.
func aim(_ ev: CGEvent, wid: CGWindowID, at pt: CGPoint, origin: CGPoint) {
    for raw in [51, 91, 92] as [UInt32] {
        if let f = CGEventField(rawValue: raw) { ev.setIntegerValueField(f, value: Int64(wid)) }
    }
    setWindowLocation?(ev, CGPoint(x: pt.x - origin.x, y: pt.y - origin.y))
}

/// Posts a press and its release as one step, so stopping never leaves a button or key down in the app.
func postTargeted(_ events: [CGEvent], pid: Int32, gap: useconds_t = 0) {
    for ev in events {
        ev.setIntegerValueField(.eventSourceUserData, value: agentEventTag)
    }
    unlessCancelled {
        for (i, ev) in events.enumerated() {
            if i > 0 { usleep(gap) }
            ev.postToPid(pid)
        }
    }
}

func postBackgroundClick(pid: Int32, wid: CGWindowID, at pt: CGPoint, origin: CGPoint, button: String, clicks: Int) {
    let isRight = button == "right"
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let mouseBtn: CGMouseButton = isRight ? .right : .left
    let count = max(1, min(3, clicks))
    let src = CGEventSource(stateID: .privateState)
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        aim(move, wid: wid, at: pt, origin: origin)
        postTargeted([move], pid: pid)
    }
    usleep(10_000)
    for c in 1...count {
        if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn),
           let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn) {
            for ev in [down, up] {
                ev.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                aim(ev, wid: wid, at: pt, origin: origin)
            }
            postTargeted([down, up], pid: pid, gap: 15_000)
            if c < count { usleep(30_000) }
        }
    }
}

func postBackgroundDrag(pid: Int32, wid: CGWindowID, from start: CGPoint, to end: CGPoint, origin: CGPoint) {
    let src = CGEventSource(stateID: .privateState)
    func event(_ type: CGEventType, _ pt: CGPoint) -> CGEvent? {
        guard let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left) else { return nil }
        if type != .mouseMoved { ev.setIntegerValueField(.mouseEventClickState, value: 1) }
        aim(ev, wid: wid, at: pt, origin: origin)
        return ev
    }
    let path = (1...10).map { CGPoint(x: start.x + (end.x - start.x) * CGFloat($0) / 10, y: start.y + (end.y - start.y) * CGFloat($0) / 10) }
    let events = [event(.mouseMoved, start), event(.leftMouseDown, start)] + path.map { event(.leftMouseDragged, $0) } + [event(.leftMouseUp, end)]
    postTargeted(events.compactMap { $0 }, pid: pid, gap: 15_000)
}

func postBackgroundScroll(pid: Int32, wid: CGWindowID, at pt: CGPoint, origin: CGPoint, deltaY: Int32, deltaX: Int32) {
    let src = CGEventSource(stateID: .privateState)
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        aim(move, wid: wid, at: pt, origin: origin)
        postTargeted([move], pid: pid)
    }
    usleep(12_000)
    if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: -deltaY, wheel2: -deltaX, wheel3: 0) {
        ev.location = pt
        aim(ev, wid: wid, at: pt, origin: origin)
        postTargeted([ev], pid: pid)
    }
}

func eventModifierFlags(_ modifiers: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for m in modifiers {
        switch m.lowercased() {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: break
        }
    }
    return flags
}

func postKey(_ keyName: String, modifiers: [String]) -> Bool {
    guard let code = keyCodeMap[keyName.lowercased()] else { return false }
    let flags = eventModifierFlags(modifiers)
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return false }
    down.flags = flags
    up.flags = flags
    postInput(down, release: up)
    usleep(20_000)
    postInput(up)
    return true
}

func postBackgroundKey(pid: Int32, keyName: String, modifiers: [String]) -> Bool {
    guard let code = keyCodeMap[keyName.lowercased()] else { return false }
    let flags = eventModifierFlags(modifiers)
    let src = CGEventSource(stateID: .privateState)
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else { return false }
    down.flags = flags
    up.flags = flags
    postTargeted([down, up], pid: pid, gap: 20_000)
    return true
}

/// Special trigger characters (`@`, `/`, `#`) that apps like WeChat, Slack, Discord, and Notion hook via
/// hardware keyCode + modifiers to open mention/command popups. Sending both the real keyCode/flags and the
/// explicit Unicode scalar guarantees the character lands correctly on any keyboard layout / IME while firing
/// the app's popup trigger.
let triggerKeyMap: [Character: (code: CGKeyCode, flags: CGEventFlags, waitUs: useconds_t)] = [
    "@": (19, .maskShift, 150_000),
    "#": (20, .maskShift, 80_000),
    "/": (44, [], 80_000),
]

func postUnicodeChunk(_ utf16: [UniChar], pid: Int32?) {
    let src = pid != nil ? CGEventSource(stateID: .privateState) : nil
    var idx = 0
    while idx < utf16.count {
        let end = min(idx + 16, utf16.count)
        let slice = Array(utf16[idx..<end])
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            slice.withUnsafeBufferPointer { buf in
                if let ptr = buf.baseAddress {
                    down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: ptr)
                    up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: ptr)
                }
            }
            if let pid {
                postTargeted([down, up], pid: pid, gap: 12_000)
            } else {
                postInput(down, release: up)
                usleep(12_000)
                postInput(up)
            }
        }
        idx = end
    }
}

func postTriggerChar(_ ch: Character, spec: (code: CGKeyCode, flags: CGEventFlags, waitUs: useconds_t), pid: Int32?) {
    let src = pid != nil ? CGEventSource(stateID: .privateState) : nil
    let utf16 = Array(String(ch).utf16)
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: spec.code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: spec.code, keyDown: false) else { return }
    down.flags = spec.flags
    up.flags = spec.flags
    utf16.withUnsafeBufferPointer { buf in
        if let ptr = buf.baseAddress {
            down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: ptr)
            up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: ptr)
        }
    }
    if let pid {
        postTargeted([down, up], pid: pid, gap: 20_000)
    } else {
        postInput(down, release: up)
        usleep(20_000)
        postInput(up)
    }
}

func postText(_ str: String, pid: Int32?) {
    var buffer = [UniChar]()
    let chars = Array(str)
    for (i, ch) in chars.enumerated() {
        if let spec = triggerKeyMap[ch] {
            if !buffer.isEmpty {
                postUnicodeChunk(buffer, pid: pid)
                buffer.removeAll(keepingCapacity: true)
            }
            postTriggerChar(ch, spec: spec, pid: pid)
            if i + 1 < chars.count { usleep(spec.waitUs) }
        } else {
            buffer.append(contentsOf: String(ch).utf16)
        }
    }
    if !buffer.isEmpty {
        postUnicodeChunk(buffer, pid: pid)
    }
}

func postUnicodeString(_ str: String) {
    postText(str, pid: nil)
}

func postBackgroundUnicodeString(pid: Int32, _ str: String) {
    postText(str, pid: pid)
}

// MARK: - Target-App Input Shield (`--daemon` mode: prevents accidental user clicks/typing on the app the Agent is operating)

final class ShieldPillView: NSView {
    var appTitle: String = ""
    var highlighted: Bool = false

    override func draw(_ dirtyRect: NSRect) {
        let bg = highlighted
            ? NSColor(calibratedRed: 0.85, green: 0.34, blue: 0.12, alpha: 0.94)
            : NSColor(calibratedRed: 0.10, green: 0.11, blue: 0.13, alpha: 0.88)
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        bg.setFill()
        path.fill()
        NSColor(calibratedWhite: 1.0, alpha: highlighted ? 0.45 : 0.18).setStroke()
        path.lineWidth = 1.0
        path.stroke()

        let dotRect = NSRect(x: 11, y: (bounds.height - 7) / 2, width: 7, height: 7)
        let dotColor = highlighted
            ? NSColor(calibratedRed: 1.0, green: 0.92, blue: 0.72, alpha: 1.0)
            : NSColor(calibratedRed: 0.98, green: 0.56, blue: 0.24, alpha: 1.0)
        dotColor.setFill()
        NSBezierPath(ovalIn: dotRect).fill()

        let labelText = highlighted
            ? "Agent 正在操作「\(appTitle)」· 窗口已锁定防误触（可在工作台接管）"
            : "Agent 正在操作「\(appTitle)」· 已防误触锁定"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .medium),
            .foregroundColor: NSColor.white,
        ]
        let attrStr = NSAttributedString(string: labelText, attributes: attrs)
        let size = attrStr.size()
        let textRect = NSRect(x: 24, y: (bounds.height - size.height) / 2, width: max(40, bounds.width - 34), height: size.height)
        attrStr.draw(in: textRect)
    }
}

final class TargetInputShield {
    static let shared = TargetInputShield()

    private let lockObj = NSLock()
    private var lockedPid: Int32 = 0
    private var lockedWid: CGWindowID = 0
    private var lockedAppName: String = ""
    private var expiresAt: CFAbsoluteTime = 0
    private var targetRects: [CGRect] = []
    private var higherRects: [CGRect] = []
    private var targetIsFront: Bool = false
    private var blockedEvents: Int = 0

    private var eventTap: CFMachPort? = nil
    private var runLoopSource: CFRunLoopSource? = nil
    private var refreshTimer: DispatchSourceTimer? = nil
    private var pillPanel: NSPanel? = nil
    private var pillView: ShieldPillView? = nil
    private var flashGeneration: Int = 0

    func lock(pid: Int32, wid: CGWindowID, appName: String, ttlSeconds: Double = 25.0) {
        guard isDaemonMode, pid > 0 else { return }
        let now = CFAbsoluteTimeGetCurrent()
        let snap = computeWindowSnapshot(pid: pid, preferredWid: wid)
        lockObj.lock()
        lockedPid = pid
        lockedWid = snap.mainWid ?? wid
        lockedAppName = appName
        expiresAt = now + max(3.0, ttlSeconds)
        targetRects = snap.targetRects
        higherRects = snap.higherRects
        targetIsFront = snap.isFront
        lockObj.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.ensureTapAndTimerOnMain()
            self?.updatePillOnMain(mainRect: snap.mainRect, wid: snap.mainWid ?? wid, appName: appName, covered: snap.covered)
        }
    }

    func unlockSync() {
        lockObj.lock()
        let wasLocked = lockedPid != 0
        lockedPid = 0
        lockedWid = 0
        lockedAppName = ""
        expiresAt = 0
        targetRects = []
        higherRects = []
        targetIsFront = false
        lockObj.unlock()
        guard isDaemonMode, wasLocked else { return }
        if Thread.isMainThread {
            teardownOnMain()
        } else {
            DispatchQueue.main.async { [weak self] in self?.teardownOnMain() }
        }
    }

    func status() -> Object {
        lockObj.lock()
        defer { lockObj.unlock() }
        let active = lockedPid > 0 && CFAbsoluteTimeGetCurrent() < expiresAt
        return [
            "locked": active,
            "pid": Int(active ? lockedPid : 0),
            "blockedEvents": blockedEvents,
        ]
    }

    private func computeWindowSnapshot(pid: Int32, preferredWid: CGWindowID) -> (mainWid: CGWindowID?, mainRect: CGRect?, targetRects: [CGRect], higherRects: [CGRect], isFront: Bool, covered: Bool) {
        let list = onScreenWindows()
        var tRects: [CGRect] = []
        var hRects: [CGRect] = []
        var foundMainIdx: Int? = nil
        var foundMainWid: CGWindowID? = nil
        var foundMainRect: CGRect? = nil

        for (idx, info) in list.enumerated() {
            guard let owner = info[kCGWindowOwnerPID as String] as? Int32,
                  let bDict = info[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
                  rect.width >= 8, rect.height >= 8 else { continue }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            if owner == pid {
                if layer == 25 && rect.minY <= 2 && rect.height <= 40 { continue }
                tRects.append(rect)
                let num = CGWindowID((info[kCGWindowNumber as String] as? UInt32) ?? 0)
                if foundMainIdx == nil && (num == preferredWid || layer == 0) {
                    foundMainIdx = idx
                    foundMainWid = num
                    foundMainRect = rect
                }
            }
        }
        if let mIdx = foundMainIdx {
            for info in list[..<mIdx] {
                guard let owner = info[kCGWindowOwnerPID as String] as? Int32, owner != pid,
                      owner != ProcessInfo.processInfo.processIdentifier,
                      let layer = info[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 30,
                      let bDict = info[kCGWindowBounds as String] as? [String: Any],
                      let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
                      rect.width >= 10, rect.height >= 10 else { continue }
                hRects.append(rect)
            }
        }
        let isFront = liveFrontPid() == pid
        var badgeCovered = false
        if let mr = foundMainRect {
            let probe = CGPoint(x: mr.midX, y: mr.minY + 18)
            badgeCovered = hRects.contains(where: { $0.contains(probe) })
        }
        return (foundMainWid, foundMainRect, tRects, hRects, isFront, badgeCovered)
    }

    private func ensureTapAndTimerOnMain() {
        if eventTap == nil {
            let mask: CGEventMask =
                (1 << CGEventType.leftMouseDown.rawValue) |
                (1 << CGEventType.leftMouseUp.rawValue) |
                (1 << CGEventType.rightMouseDown.rawValue) |
                (1 << CGEventType.rightMouseUp.rawValue) |
                (1 << CGEventType.otherMouseDown.rawValue) |
                (1 << CGEventType.otherMouseUp.rawValue) |
                (1 << CGEventType.leftMouseDragged.rawValue) |
                (1 << CGEventType.rightMouseDragged.rawValue) |
                (1 << CGEventType.scrollWheel.rawValue) |
                (1 << CGEventType.keyDown.rawValue) |
                (1 << CGEventType.keyUp.rawValue)

            let refcon = Unmanaged.passUnretained(self).toOpaque()
            if let tap = CGEvent.tapCreate(
                tap: .cghidEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: { _, type, event, userInfo -> Unmanaged<CGEvent>? in
                    guard let userInfo else { return Unmanaged.passUnretained(event) }
                    let shield = Unmanaged<TargetInputShield>.fromOpaque(userInfo).takeUnretainedValue()
                    return shield.handleTapEvent(type: type, event: event)
                },
                userInfo: refcon
            ) {
                let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
                CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
                CGEvent.tapEnable(tap: tap, enable: true)
                eventTap = tap
                runLoopSource = src
            }
        } else if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: true)
        }

        if refreshTimer == nil {
            let timer = DispatchSource.makeTimerSource(queue: .main)
            timer.schedule(deadline: .now() + .milliseconds(200), repeating: .milliseconds(200))
            timer.setEventHandler { [weak self] in self?.refreshOnMain() }
            timer.resume()
            refreshTimer = timer
        }
    }

    private func refreshOnMain() {
        lockObj.lock()
        let pid = lockedPid
        let wid = lockedWid
        let name = lockedAppName
        let exp = expiresAt
        lockObj.unlock()

        if pid <= 0 || CFAbsoluteTimeGetCurrent() >= exp {
            unlockSync()
            return
        }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated, !app.isHidden else {
            unlockSync()
            return
        }
        let snap = computeWindowSnapshot(pid: pid, preferredWid: wid)
        lockObj.lock()
        if lockedPid == pid {
            if let mw = snap.mainWid { lockedWid = mw }
            targetRects = snap.targetRects
            higherRects = snap.higherRects
            targetIsFront = snap.isFront
        }
        lockObj.unlock()
        updatePillOnMain(mainRect: snap.mainRect, wid: snap.mainWid ?? wid, appName: name, covered: snap.covered)
    }

    private func updatePillOnMain(mainRect: CGRect?, wid: CGWindowID, appName: String, covered: Bool) {
        guard let rect = mainRect, !covered, rect.width >= 180, rect.height >= 80 else {
            pillPanel?.orderOut(nil)
            return
        }
        let highlighted = pillView?.highlighted ?? false
        let width: CGFloat = min(max(230, CGFloat(appName.count) * 12 + (highlighted ? 275 : 185)), rect.width - 24)
        let height: CGFloat = 28
        let primaryH = NSScreen.screens.first(where: { $0.frame.origin == .zero })?.frame.height
            ?? NSScreen.main?.frame.height ?? 900
        let cgX = rect.minX + (rect.width - width) / 2
        let cgY = rect.minY + 8
        let nsFrame = NSRect(x: cgX, y: primaryH - cgY - height, width: width, height: height)

        if pillPanel == nil {
            let panel = NSPanel(
                contentRect: nsFrame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = true
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.sharingType = .none
            panel.level = .normal
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            let view = ShieldPillView(frame: NSRect(origin: .zero, size: nsFrame.size))
            view.autoresizingMask = [.width, .height]
            panel.contentView = view
            pillPanel = panel
            pillView = view
        }
        pillView?.appTitle = String(appName.prefix(16))
        pillPanel?.setFrame(nsFrame, display: true)
        pillView?.needsDisplay = true
        if wid > 0 {
            pillPanel?.order(.above, relativeTo: Int(wid))
        } else {
            pillPanel?.orderFrontRegardless()
        }
    }

    private func flashPill() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let view = self.pillView else { return }
            self.flashGeneration += 1
            let gen = self.flashGeneration
            view.highlighted = true
            self.refreshOnMain()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { [weak self] in
                guard let self, self.flashGeneration == gen else { return }
                self.pillView?.highlighted = false
                self.refreshOnMain()
            }
        }
    }

    private func teardownOnMain() {
        refreshTimer?.cancel()
        refreshTimer = nil
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        pillView?.highlighted = false
        pillPanel?.orderOut(nil)
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lockObj.lock()
            let stillActive = lockedPid > 0 && CFAbsoluteTimeGetCurrent() < expiresAt
            lockObj.unlock()
            if stillActive, let tap = eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }
        // Synthetic Agent events always pass straight through.
        if event.getIntegerValueField(.eventSourceUserData) == agentEventTag {
            return Unmanaged.passUnretained(event)
        }

        lockObj.lock()
        let pid = lockedPid
        let exp = expiresAt
        let tRects = targetRects
        let hRects = higherRects
        let isFront = targetIsFront
        lockObj.unlock()

        guard pid > 0, CFAbsoluteTimeGetCurrent() < exp else {
            return Unmanaged.passUnretained(event)
        }

        switch type {
        case .keyDown, .keyUp:
            // Always allow global app switching (Cmd+Tab, Cmd+Space, Ctrl+Up, etc.) so user is never trapped.
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            if event.flags.contains(.maskCommand) && (keyCode == 48 || keyCode == 49 || keyCode == 50) {
                return Unmanaged.passUnretained(event)
            }
            if isFront {
                lockObj.lock(); blockedEvents += 1; lockObj.unlock()
                flashPill()
                return nil
            }
            return Unmanaged.passUnretained(event)

        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
             .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .scrollWheel:
            let pt = event.location
            if hRects.contains(where: { $0.contains(pt) }) {
                return Unmanaged.passUnretained(event)
            }
            if tRects.contains(where: { $0.contains(pt) }) {
                lockObj.lock(); blockedEvents += 1; lockObj.unlock()
                if type == .leftMouseDown || type == .rightMouseDown {
                    flashPill()
                }
                return nil
            }
            return Unmanaged.passUnretained(event)

        default:
            return Unmanaged.passUnretained(event)
        }
    }
}

// MARK: - Apple Vision OCR Engine (`click_text` & `ocr: true`)

let visionWarmLock = NSLock()
var visionWarmState = 0 // 0 = idle, 1 = warming, 2 = ready

func isVisionReady() -> Bool {
    visionWarmLock.lock()
    defer { visionWarmLock.unlock() }
    return visionWarmState == 2
}

/// Pre-warms Apple Vision's zh-Hans/en-US neural recognition pipeline asynchronously once per daemon process,
/// eliminating the ~15–35s cold CoreML/ANE load penalty from live `click_text` calls.
func prewarmVisionAsync() {
    visionWarmLock.lock()
    if visionWarmState != 0 {
        visionWarmLock.unlock()
        return
    }
    visionWarmState = 1
    visionWarmLock.unlock()

    DispatchQueue.global(qos: .utility).async {
        if let ctx = CGContext(
            data: nil,
            width: 32,
            height: 16,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) {
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: 32, height: 16))
            if let dummy = ctx.makeImage() {
                let req = VNRecognizeTextRequest()
                req.recognitionLevel = .accurate
                req.recognitionLanguages = ["zh-Hans", "en-US"]
                req.usesLanguageCorrection = false
                try? VNImageRequestHandler(cgImage: dummy, options: [:]).perform([req])
            }
        }
        visionWarmLock.lock()
        visionWarmState = 2
        visionWarmLock.unlock()
    }
}

/// Waits briefly for Vision pre-warm; returns false if still compiling cold models so callers fail fast instead of hitting bridge timeout.
func ensureVisionReady(maxWaitSeconds: Double) -> Bool {
    if !isDaemonMode { return true }
    prewarmVisionAsync()
    let deadline = Date().addingTimeInterval(maxWaitSeconds)
    while !isVisionReady() {
        if Date() >= deadline { return false }
        usleep(25_000)
    }
    return true
}

func cropImageForRegion(_ img: CGImage, screenRect: CGRect, region: String?) -> (image: CGImage, screenRect: CGRect) {
    guard let r = region?.lowercased(), !r.isEmpty else { return (img, screenRect) }
    let frac: CGRect?
    switch r {
    case "left": frac = CGRect(x: 0.0, y: 0.0, width: 0.42, height: 1.0)
    case "right": frac = CGRect(x: 0.22, y: 0.0, width: 0.78, height: 1.0)
    case "top": frac = CGRect(x: 0.0, y: 0.0, width: 1.0, height: 0.36)
    case "bottom": frac = CGRect(x: 0.0, y: 0.52, width: 1.0, height: 0.48)
    case "center": frac = CGRect(x: 0.16, y: 0.12, width: 0.72, height: 0.76)
    default: frac = nil
    }
    guard let f = frac else { return (img, screenRect) }
    let iw = CGFloat(img.width), ih = CGFloat(img.height)
    let px = CGRect(
        x: floor(f.minX * iw),
        y: floor(f.minY * ih),
        width: min(iw - floor(f.minX * iw), ceil(f.width * iw)),
        height: min(ih - floor(f.minY * ih), ceil(f.height * ih))
    )
    guard px.width >= 16, px.height >= 16, let cropped = img.cropping(to: px) else {
        return (img, screenRect)
    }
    let subRect = CGRect(
        x: screenRect.minX + (px.minX / iw) * screenRect.width,
        y: screenRect.minY + (px.minY / ih) * screenRect.height,
        width: (px.width / iw) * screenRect.width,
        height: (px.height / ih) * screenRect.height
    )
    return (cropped, subRect)
}

struct OcrItem {
    let text: String
    let screenPt: CGPoint
    let localX: CGFloat
    let localY: CGFloat
    let width: CGFloat
    let height: CGFloat
    let score: Double
    let inPopup: Bool
}

func normalizeOcrText(_ s: String) -> String {
    s.trimmingCharacters(in: .whitespacesAndNewlines)
        .components(separatedBy: .whitespacesAndNewlines)
        .filter { !$0.isEmpty }
        .joined(separator: " ")
}

/// Strips a single leading icon glyph OCR artifact (e.g. `"@ 引用"` -> `"引用"`, `"可 删除"` -> `"删除"`).
func stripLeadingIconToken(_ norm: String) -> String? {
    let parts = norm.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
    guard parts.count == 2, parts[0].count <= 2 else { return nil }
    return String(parts[1])
}

func recognizeScreenTexts(in img: CGImage, screenRect: CGRect, mainRect: CGRect, query: String?, inPopup: Bool) -> [OcrItem] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "en-US"]
    req.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: img, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return []
    }
    visionWarmLock.lock()
    visionWarmState = 2
    visionWarmLock.unlock()
    guard let observations = req.results else { return [] }
    let normQuery = query.map { normalizeOcrText($0).lowercased() } ?? ""
    let compactQuery = normQuery.replacingOccurrences(of: " ", with: "")
    var items: [OcrItem] = []

    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        let raw = top.string
        let norm = normalizeOcrText(raw)
        if norm.isEmpty { continue }

        var box = obs.boundingBox
        var score = Double(top.confidence)

        if !normQuery.isEmpty {
            let lower = norm.lowercased()
            let compact = lower.replacingOccurrences(of: " ", with: "")
            let stripped = stripLeadingIconToken(lower)

            if lower == normQuery || compact == compactQuery {
                score = 100.0
            } else if let st = stripped, st == normQuery || st.replacingOccurrences(of: " ", with: "") == compactQuery {
                score = 94.0
            } else if lower.hasPrefix(normQuery) || lower.hasSuffix(normQuery) || compact.hasPrefix(compactQuery) || compact.hasSuffix(compactQuery) {
                let ratio = Double(max(1, compactQuery.count)) / Double(max(1, compact.count))
                score = max(70.0, 86.0 * ratio + 10.0 * min(1.0, ratio))
            } else if lower.contains(normQuery) || compact.contains(compactQuery) {
                let ratio = Double(max(1, compactQuery.count)) / Double(max(1, compact.count))
                score = max(46.0, 68.0 * ratio + 10.0 * min(1.0, ratio))
            } else {
                continue
            }

            // Refine bounding box to the exact matched substring (e.g. "引用" inside "@ 引用").
            if let q = query,
               let range = raw.range(of: q.trimmingCharacters(in: .whitespacesAndNewlines), options: [.caseInsensitive, .diacriticInsensitive]),
               let subBox = try? top.boundingBox(for: range),
               subBox.boundingBox.width > 0.002, subBox.boundingBox.height > 0.002 {
                box = subBox.boundingBox
            }
        }

        let sx = screenRect.minX + box.midX * screenRect.width
        let sy = screenRect.minY + (1.0 - box.midY) * screenRect.height
        let lx = sx - mainRect.minX
        let ly = sy - mainRect.minY
        items.append(OcrItem(
            text: norm,
            screenPt: CGPoint(x: sx, y: sy),
            localX: lx,
            localY: ly,
            width: box.width * screenRect.width,
            height: box.height * screenRect.height,
            score: score,
            inPopup: inPopup
        ))
    }
    return items
}

func regionMatches(_ item: OcrItem, region: String?, mainRect: CGRect) -> Bool {
    guard let r = region?.lowercased(), !r.isEmpty else { return true }
    switch r {
    case "popup": return item.inPopup
    case "left": return item.localX <= mainRect.width * 0.36
    case "right": return item.localX >= mainRect.width * 0.24
    case "top": return item.localY <= mainRect.height * 0.32
    case "bottom": return item.localY >= mainRect.height * 0.55
    case "center": return item.localX >= mainRect.width * 0.20 && item.localX <= mainRect.width * 0.85
    default: return true
    }
}

func deduplicateOcrItems(_ list: [OcrItem]) -> [OcrItem] {
    var out: [OcrItem] = []
    for item in list.sorted(by: { $0.score > $1.score }) {
        if out.contains(where: { hypot($0.screenPt.x - item.screenPt.x, $0.screenPt.y - item.screenPt.y) < 14 }) {
            continue
        }
        out.append(item)
    }
    return out
}

/// The words in a picture of a window, row by row, each with the middle of it in window coordinates.
func words(in img: CGImage, size: CGSize) -> [(text: String, x: Int, y: Int)] {
    let rect = CGRect(origin: .zero, size: size)
    let found = deduplicateOcrItems(recognizeScreenTexts(in: img, screenRect: rect, mainRect: rect, query: nil, inPopup: false))
    var rows: [[OcrItem]] = []
    for item in found.sorted(by: { $0.localY < $1.localY }) {
        if let first = rows.last?.first, item.localY - first.localY <= 10 { rows[rows.count - 1].append(item) } else { rows.append([item]) }
    }
    return rows.flatMap { $0.sorted { $0.localX < $1.localX } }.map { ($0.text, Int($0.localX.rounded()), Int($0.localY.rounded())) }
}

/// The picture this request answers with, when its words are wanted too. They are read after the request is over:
/// that takes a few tenths of a second, in which other sessions can go on.
var unread: (image: CGImage, size: CGSize)? = nil

func withWords(_ out: Object, _ picture: (image: CGImage, size: CGSize)) -> Object {
    guard ensureVisionReady(maxWaitSeconds: 0.4) else { return out }
    var found: [(text: String, x: Int, y: Int)]? = nil
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .userInitiated).async {
        found = words(in: picture.image, size: picture.size)
        done.signal()
    }
    // On a very busy Mac the answer goes out without them. After a timeout the other thread may still be writing.
    guard done.wait(timeout: .now() + 2.5) == .success, let texts = found else { return out }
    // A window full of prose would fill up the agent's context. Its lines get shorter, so all of them stay clickable.
    let limit = 200, room = texts.reduce(0) { $0 + $1.text.count } > 6000 ? 50 : 160
    var out = out
    out["texts"] = texts.prefix(limit).map { [$0.text.count > room ? $0.text.prefix(room) + "…" : $0.text, $0.x, $0.y] as [Any] }
    if texts.count > limit { out["textsLeftOut"] = texts.count - limit }
    return out
}

// MARK: - Typing After a Click That Changed Nothing
//
// A click into a field that already has the cursor changes nothing on screen, and neither does a click that went
// wrong. What is typed next tells them apart: it appears in the field that was clicked, or somewhere else.

/// Where something changed in the plain area around `point`, which is the field that was clicked. The area ends at
/// borders and other colours, so a change in the next field does not count. Pictures are rows of grey values.
func changedArea(_ before: [UInt8], _ after: [UInt8], width: Int, around point: CGPoint) -> CGRect? {
    let height = width > 0 ? before.count / width : 0
    guard height > 0, before.count == width * height, after.count == before.count else { return nil }
    let px = max(0, min(width - 1, Int(point.x))), py = max(0, min(height - 1, Int(point.y)))
    var votes = [Int](repeating: 0, count: 256)
    var near = [(at: Int, away: Int)]()
    for y in max(0, py - 8)...min(height - 1, py + 8) {
        for x in max(0, px - 8)...min(width - 1, px + 8) {
            votes[Int(before[y * width + x])] += 1
            near.append((y * width + x, (x - px) * (x - px) + (y - py) * (y - py)))
        }
    }
    let plain = votes.indices.max { votes[$0] < votes[$1] } ?? 255
    guard let start = near.filter({ abs(Int(before[$0.at]) - plain) <= 2 }).min(by: { $0.away < $1.away })?.at else { return nil }
    var seen = [Bool](repeating: false, count: before.count)
    var open = [start]
    seen[start] = true
    var left = width, right = -1, top = height, bottom = -1
    before.withUnsafeBufferPointer { old in
        after.withUnsafeBufferPointer { new in
            seen.withUnsafeMutableBufferPointer { seen in
                while let i = open.popLast() {
                    let x = i % width, y = i / width
                    // Text that made way for the typed one, such as a placeholder, is not plain but did change.
                    if abs(Int(old[i]) - Int(new[i])) > 12 {
                        left = min(left, x); right = max(right, x); top = min(top, y); bottom = max(bottom, y)
                    }
                    guard abs(Int(old[i]) - plain) <= 2 else { continue }
                    if x > 0, !seen[i - 1] { seen[i - 1] = true; open.append(i - 1) }
                    if x < width - 1, !seen[i + 1] { seen[i + 1] = true; open.append(i + 1) }
                    if y > 0, !seen[i - width] { seen[i - width] = true; open.append(i - width) }
                    if y < height - 1, !seen[i + width] { seen[i + width] = true; open.append(i + width) }
                }
            }
        }
    }
    guard right >= 0 else { return nil }
    // The plain area can reach around the end of a line between two fields. Nothing that long is part of a text.
    func isPlain(_ x: Int, _ y: Int) -> Bool { abs(Int(before[y * width + x]) - plain) <= 2 }
    let sx = start % width, sy = start / width
    let tx = max(left, min(right, sx)), ty = max(top, min(bottom, sy)), way = max(abs(tx - sx), abs(ty - sy))
    for k in 0...way where way > 0 {
        let x = sx + (tx - sx) * k / way, y = sy + (ty - sy) * k / way
        if isPlain(x, y) { continue }
        var from = x, to = x, up = y, down = y
        while from > 0, !isPlain(from - 1, y) { from -= 1 }
        while to < width - 1, !isPlain(to + 1, y) { to += 1 }
        while up > 0, !isPlain(x, up - 1) { up -= 1 }
        while down < height - 1, !isPlain(x, down + 1) { down += 1 }
        if to - from >= 120 || down - up >= 60 { return nil }
    }
    return CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1)
}

/// Whether enough of `typed` stands in one of `lines`. Nil when nothing in it can be recognised reliably: single
/// characters, emoji and scripts the recognition is not set up for.
func reads(_ typed: String, in lines: [String]) -> Bool? {
    // Letters that look alike are one letter here, and so are the two forms of a Chinese character.
    let same: [Character: Character] = ["0": "o", "1": "l", "i": "l"]
    func plain(_ s: String) -> [Character] {
        let s = s.precomposedStringWithCompatibilityMapping.lowercased()
        return (s.applyingTransform(StringTransform("Hant-Hans"), reverse: false) ?? s).map { same[$0] ?? $0 }
    }
    func known(_ ch: Character) -> Bool {
        (ch.isASCII && (ch.isLetter || ch.isNumber)) || ch.unicodeScalars.allSatisfy { (0x4E00...0x9FFF).contains($0.value) }
    }
    var runs: [[Character]] = [[]]
    for ch in plain(typed) where !ch.isWhitespace && !ch.isPunctuation {
        if known(ch) { runs[runs.count - 1].append(ch) } else { runs.append([]) }
    }
    let wanted = runs.max { $0.count < $1.count } ?? []
    guard wanted.count > 1 else { return nil }
    let enough = min(3, max(2, wanted.count - 1))
    return lines.contains { line in
        var row = [Int](repeating: 0, count: wanted.count + 1)
        for ch in plain(line) where known(ch) {
            for i in stride(from: wanted.count, to: 0, by: -1) {
                row[i] = wanted[i - 1] == ch ? row[i - 1] + 1 : 0
                if row[i] >= enough { return true }
            }
        }
        return false
    }
}

/// The lines in one part of a picture. Small print is enlarged first, or single words would be missed.
func lines(in img: CGImage, _ area: CGRect) -> [String] {
    let bounds = CGRect(x: 0, y: 0, width: img.width, height: img.height)
    guard let part = img.cropping(to: area.insetBy(dx: -8, dy: -6).intersection(bounds).integral) else { return [] }
    let zoom = part.height < 60 && part.width < 900 ? 3 : 1
    var sharp = part
    if zoom > 1, let ctx = CGContext(data: nil, width: part.width * zoom, height: part.height * zoom, bitsPerComponent: 8, bytesPerRow: 0,
                                     space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) {
        ctx.interpolationQuality = .high
        ctx.draw(part, in: CGRect(x: 0, y: 0, width: part.width * zoom, height: part.height * zoom))
        sharp = ctx.makeImage() ?? part
    }
    return recognizeScreenTexts(in: sharp, screenRect: area, mainRect: area, query: nil, inPopup: false).map(\.text)
}

// MARK: - Helpers & Request Dispatch

func windowList(_ windows: [AXUIElement]) -> [Object] {
    windows.prefix(24).enumerated().map { index, window in
        var obj: Object = ["index": index, "title": text(window), "minimized": isMinimized(window)]
        if let rect = axFrame(window) {
            obj["frame"] = [
                "x": Int(rect.origin.x.rounded()),
                "y": Int(rect.origin.y.rounded()),
                "w": Int(rect.size.width.rounded()),
                "h": Int(rect.size.height.rounded()),
            ]
        }
        return obj
    }
}

func appWindows(_ pid: Int32) -> [AXUIElement] {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.4)
    return (attribute(root, kAXWindowsAttribute) as? [AXUIElement]) ?? []
}

/// The user is using the mouse or keyboard right now, so nothing may take the front from them.
func userIsBusy() -> Bool { userIdleSeconds() < 2.0 }

/// Finds an app by the name shown in Finder, its file name or its bundle id.
func locateApp(_ name: String) throws -> URL {
    if name.contains("."), let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) { return url }
    let wanted = name.lowercased().hasSuffix(".app") ? String(name.lowercased().dropLast(4)) : name.lowercased()
    let fm = FileManager.default
    let roots = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
                 "/System/Library/CoreServices", NSHomeDirectory() + "/Applications"]
    var found = [(url: URL, names: [String])]()
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        if let url = app.bundleURL { found.append((url, [app.localizedName ?? "", url.deletingPathExtension().lastPathComponent])) }
    }
    for root in roots {
        for file in (try? fm.contentsOfDirectory(atPath: root)) ?? [] where file.hasSuffix(".app") {
            let path = root + "/" + file
            let shown = fm.displayName(atPath: path)
            found.append((URL(fileURLWithPath: path), [shown.hasSuffix(".app") ? String(shown.dropLast(4)) : shown, String(file.dropLast(4))]))
        }
    }
    if let exact = found.first(where: { $0.names.contains { $0.lowercased() == wanted } }) { return exact.url }
    var partial = [String: (url: URL, name: String)]()
    for item in found where item.names.contains(where: { $0.lowercased().contains(wanted) }) {
        partial[item.url.standardizedFileURL.path] = (item.url, item.names[0])
    }
    if partial.count == 1, let only = partial.values.first { return only.url }
    if partial.isEmpty { try fail("没有找到软件「\(name)」") }
    try fail("有多个匹配的软件，请写完整名称：" + partial.values.map(\.name).sorted().prefix(6).joined(separator: "、"))
}

func handleRequest(_ query: Object) throws -> Never {
    guard let action = query["action"] as? String else { try fail("无效请求") }

    if action == "ping" {
        try finish(["ok": true, "daemon": isDaemonMode, "visionReady": isVisionReady()])
    }

    if action == "unlock" {
        TargetInputShield.shared.unlockSync()
        endPeeks(keepMenus: true)
        try finish(["ok": true])
    }

    if action == "shield_status" {
        try finish(TargetInputShield.shared.status())
    }

    if action == "status" {
        try finish([
            "trusted": AXIsProcessTrusted(),
            "screenRecording": CGPreflightScreenCaptureAccess(),
        ])
    }

    if action == "apps" {
        // Menu bar apps count too, while they show a window.
        let shown = Set(onScreenWindows().filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.compactMap { $0[kCGWindowOwnerPID as String] as? Int32 })
        let front = liveFrontPid()
        let list = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular || shown.contains($0.processIdentifier) }
            .compactMap { applicationInfo($0, front: front) }
        try finish(["apps": list])
    }

    guard AXIsProcessTrusted() else { try fail("请先在系统设置「隐私与安全性 → 辅助功能（macOS 27 为设备控制和数据访问）」中允许 hsocial") }

    if action == "open" {
        guard let name = query["name"] as? String, !name.isEmpty, name.count <= 120 else { try fail("请提供软件名称") }
        let silent = (query["silent"] as? Bool) ?? false
        let activates = !silent && !userIsBusy()
        let fallback = ((query["fallback"] as? String) == "idle_borrow") ? "idle_borrow" : "strict"
        let url = try locateApp(name)
        guard let bundle = Bundle(url: url)?.bundleIdentifier, !isBlockedBundle(bundle) else { try fail("这个软件不允许控制") }

        // Inspect all live instances of this bundle (handles multi-process apps like Chrome).
        let instances = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
            .filter { !$0.isTerminated && applicationInfo($0) != nil }

        var fallbackHiddenOrMin: (app: NSRunningApplication, info: Object, windows: [AXUIElement], state: String)? = nil
        for running in instances {
            guard let ready = applicationInfo(running) else { continue }
            let list = appWindows(running.processIdentifier)
            if list.isEmpty { continue }
            let hasVisibleWin = !running.isHidden && list.contains(where: { !isMinimized($0) })
            if hasVisibleWin {
                let isFront = liveFrontPid() == running.processIdentifier
                try finish([
                    "app": ready,
                    "windows": windowList(list),
                    "windowState": isFront ? "visible" : "occluded",
                    "reused": true,
                ])
            }
            if fallbackHiddenOrMin == nil {
                fallbackHiddenOrMin = (running, ready, list, running.isHidden ? "hidden" : "minimized")
            }
        }

        // In strict silent mode, do not force hidden or all-minimized apps to pop onto the screen.
        if silent, fallback == "strict", let dormant = fallbackHiddenOrMin {
            try finish([
                "app": dormant.info,
                "windows": windowList(dormant.windows),
                "windowState": dormant.state,
                "reused": true,
                "needsForeground": true,
                "note": "静默模式：「\(name)」当前处于\(dormant.state == "hidden" ? "隐藏" : "最小化")状态，已避免强行弹出窗口；如需查看请先展开该窗口。",
            ])
        }

        let prevFrontPid = liveFrontPid()
        let config = NSWorkspace.OpenConfiguration()
        config.activates = activates
        let done = DispatchSemaphore(value: 0)
        var opened: NSRunningApplication?
        NSWorkspace.shared.openApplication(at: url, configuration: config) { app, _ in
            opened = app
            done.signal()
        }
        let openWait = min(6.0, max(1.0, remainingSeconds() - 1.5))
        guard done.wait(timeout: .now() + openWait) == .success, let app = opened else { try fail("软件没有打开，请稍后重试") }
        var info = applicationInfo(app)
        var list = appWindows(app.processIdentifier)
        while (info == nil || list.isEmpty) && remainingSeconds() > 1.0 {
            usleep(200_000)
            info = applicationInfo(app)
            list = appWindows(app.processIdentifier)
        }
        var restored = true
        if !activates, let prevPid = prevFrontPid, prevPid != app.processIdentifier, liveFrontPid() == app.processIdentifier {
            restored = restoreFrontApp(pid: prevPid)
        }
        guard let ready = info else { try fail("这个软件没有可以控制的窗口") }
        var out: Object = [
            "app": ready,
            "windows": windowList(list),
            "windowState": instances.isEmpty ? "launched" : "reopened",
            "reused": false,
        ]
        if !restored { out["restored"] = false }
        try finish(out)
    }

    guard let pid = query["pid"] as? Int32,
          let app = NSRunningApplication(processIdentifier: pid),
          let info = applicationInfo(app),
          let launch = query["launch"] as? Double,
          (info["launch"] as? Double) == launch,
          let bundle = query["bundle"] as? String,
          bundle == app.bundleIdentifier else {
        try fail("应用已经关闭或重启，请重新选择")
    }

    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.4)
    let windows = appWindows(pid)

    if action == "blur" { endPeeks(pid: pid) }

    if action == "windows" {
        try finish(["windows": windowList(windows)])
    }

    func belongs(_ node: AXUIElement) -> Bool {
        var owner: pid_t = 0
        return AXUIElementGetPid(node, &owner) == .success && owner == pid
    }

    // Raising a window reorders the list. Follow the title when exactly one window still has it.
    let index: Int = {
        let asked = (query["window"] as? Int) ?? -1
        guard let title = query["title"] as? String, !title.isEmpty else { return asked }
        if windows.indices.contains(asked), text(windows[asked]) == title { return asked }
        let same = windows.indices.filter { text(windows[$0]) == title }
        return same.count == 1 ? same[0] : asked
    }()
    guard windows.indices.contains(index),
          index < 24,
          belongs(windows[index]) else {
        try fail("窗口已变化，请重新选择")
    }

    let window = windows[index]
    let currentTitle = text(window)
    let isAgent = (query["agent"] as? Bool) == true
    /// Behind all other windows the app would not draw what happens, so an edge comes into view first.
    let justUncovered = isAgent && !["raise", "blur", "snapshot"].contains(action) && keepDrawing(window, pid: pid, title: currentTitle)
    let winRect = axFrame(window)
    let silentMode = (query["silent"] as? Bool) ?? false
    let fallbackMode = ((query["fallback"] as? String) == "idle_borrow") ? "idle_borrow" : "strict"
    let appName = (info["name"] as? String) ?? bundle
    /// Return a picture of the window after the action, so the caller needs no second call to look.
    let wantsLook = (query["look"] as? Bool) == true
    /// The words in that picture as well.
    let wantsWords = (query["ocr"] as? Bool) == true
    let fastStep = (query["fast"] as? Bool) == true && !wantsLook
    let lockTarget = (query["lockTarget"] as? Bool) == true
    let lockTtl = (query["lockTtl"] as? Double) ?? 25.0
    let lookMaxDim = CGFloat((query["maxDim"] as? Double) ?? 1366)
    let lookQuality = ((query["quality"] as? Double) ?? 62) / 100
    /// The user's own mouse, keyboard and front window are only borrowed when they chose that in Settings.
    let mayBorrow = fallbackMode == "idle_borrow"
    /// The agent saw that targeted input had no effect and asks for them.
    let wantsReal = mayBorrow && (query["real"] as? Bool) == true

    func windowFrame() -> CGRect? { axFrame(window) ?? winRect }

    if isAgent && lockTarget, let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle) {
        TargetInputShield.shared.lock(pid: pid, wid: wid, appName: appName, ttlSeconds: lockTtl)
    }

    func picture(_ img: CGImage) -> Object {
        let sent = scaled(img, maxDim: lookMaxDim)
        guard let jpeg = jpegBase64(sent, quality: lookQuality) else { return [:] }
        let size = windowFrame()?.size ?? CGSize(width: img.width, height: img.height)
        if wantsWords { unread = (img, size) }
        return [
            "image": jpeg,
            "width": Int(size.width.rounded()),
            "height": Int(size.height.rounded()),
            "imageWidth": sent.width,
            "imageHeight": sent.height,
        ]
    }

    func capture() -> CGImage? {
        captureWindowImage(pid: pid, axRect: windowFrame(), title: text(window), maxDim: .infinity)
    }

    /// Ends an action: waits for the window to come to rest and adds its picture when asked to.
    func finishAction(_ out: Object, image: CGImage? = nil) throws -> Never {
        var out = out
        if quietlyFocused { out["focused"] = true }
        // The step is over. The window keeps its focus, or a menu it just opened would close before the next step.
        unlessCancelled { pendingQuietBlur = nil }
        if wantsLook, let img = image ?? settle(before: nil, point: nil).image {
            out.merge(picture(img)) { old, _ in old }
        }
        try finish(out)
    }

    /// Follows the window until it changed and stopped moving, or clearly does nothing.
    func settle(before: VisualSample?, point: CGPoint?, wid: CGWindowID? = nil) -> (image: CGImage?, changed: Bool) {
        let start = Date()
        var last: (image: CGImage, sample: VisualSample)? = nil
        var changed = false
        let coveredNow = wid.map { isFullyCovered($0) } ?? false
        let maxUnchanged = wantsLook ? (coveredNow ? 0.18 : 0.24) : 0.16
        let maxTotal = wantsLook ? (coveredNow ? 0.35 : 0.72) : 0.24
        usleep(35_000)
        while remainingSeconds() > 1.0 {
            let frame = wid.flatMap { windowBounds($0) } ?? windowFrame()
            let pops = popupSignature(pid: pid, mainWid: wid, mainRect: frame)
            guard let img = capture(), let now = sampleVisual(img, axRect: frame, localPoint: point, popups: pops) else { break }
            if let before, samplesDiffer(before, now) { changed = true }
            let still = last.map { !samplesDiffer($0.sample, now) } ?? false
            last = (img, now)
            let spent = Date().timeIntervalSince(start)
            if !wantsLook && changed { break }
            if still && (changed || before == nil || spent >= maxUnchanged) { break }
            if spent >= maxTotal { break }
            usleep(40_000)
        }
        return (last?.image, changed)
    }

    var quietlyFocused = false

    func activePopups(_ wid: CGWindowID) -> [PopupWindow] {
        guard let rect = windowBounds(wid) ?? windowFrame() else { return [] }
        return samePidPopups(pid: pid, mainWid: wid, mainRect: rect)
    }

    /// Lets this window take input while the user's app stays in front. Returns why not, if it cannot.
    func focusQuietly(_ wid: CGWindowID, hasPopup: Bool = false) -> String? {
        guard quietFocusAvailable else { return nil }
        if liveFrontPid() == pid {
            if hasPopup || keyboardReachesWindow(root: root, window: window, hasPopup: hasPopup) { return nil }
            // Another window of the same app: moving the focus would send the user's typing here.
            if userIdleSeconds() < 1.0 { return "用户正在使用「\(appName)」的另一个窗口。" }
            postQuietKeyWindow(pid: pid, wid: wid)
            usleep(60_000)
            return nil
        }
        quietlyFocused = true
        // Still focused from the step before (or a transient popup of this window is open).
        if believesActive(root) && (hasPopup || isTargetFocusedWindow(root: root, window: window)) { return nil }
        unlessCancelled {
            pendingQuietBlur = { if liveFrontPid() != pid { postQuietActive(pid: pid, wid: wid, false) } }
            postQuietActive(pid: pid, wid: wid, true)
        }
        usleep(10_000)
        if !hasPopup { postQuietKeyWindow(pid: pid, wid: wid) }
        for _ in 0..<15 {
            usleep(10_000)
            if believesActive(root) && (hasPopup || isTargetFocusedWindow(root: root, window: window)) { break }
        }
        usleep(10_000)
        return nil
    }

    /// Brings the window to the front once, unless the user is busy elsewhere.
    func showPolitely() -> Bool {
        if liveFrontPid() == pid && !isMinimized(window) && isTargetFocusedWindow(root: root, window: window) { return true }
        unlessCancelled {
            if app.isHidden { app.unhide() }
            if isMinimized(window) { AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
        }
        if userIsBusy() { return false }
        unlessCancelled {
            app.activate()
            AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        }
        for _ in 0..<20 {
            usleep(30_000)
            if liveFrontPid() == pid { return true }
        }
        return false
    }

    if action == "blur" {
        TargetInputShield.shared.unlockSync()
        if quietFocusAvailable, liveFrontPid() != pid, believesActive(root),
           let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle) {
            postQuietActive(pid: pid, wid: wid, false)
        }
        try finish(["ok": true])
    }

    func borrowForegroundAndRun(_ body: () throws -> Void) throws -> Object {
        guard remainingSeconds() > 2.0 else {
            return [
                "ok": false,
                "mode": "idle_borrow",
                "delivered": false,
                "deferred": true,
                "note": "单次操作剩余时间不足，为避免中途打断已取消借用前台，请重试。",
            ]
        }
        let waitDeadline = min(Date().addingTimeInterval(3.5), processDeadline.addingTimeInterval(-1.8))
        while userIdleSeconds() < 1.5 {
            if Date() >= waitDeadline {
                return [
                    "ok": false,
                    "mode": "idle_borrow",
                    "delivered": false,
                    "deferred": true,
                    "note": "检测到用户正在操作键鼠，已暂停切换窗口避免打扰，请稍后重试。",
                ]
            }
            usleep(120_000)
        }
        // Re-check right before borrowing to shrink the race window against sudden user input.
        if userIdleSeconds() < 1.2 {
            return [
                "ok": false,
                "mode": "idle_borrow",
                "delivered": false,
                "deferred": true,
                "note": "检测到用户刚刚操作键鼠，已暂停切换窗口避免打扰。",
            ]
        }
        let prevPid = liveFrontPid()
        let prevMouse = currentMousePosition()
        let wasMinimized = isMinimized(window)
        registerBorrowRestore(BorrowRestoreState(
            prevAppPid: prevPid,
            prevMouse: prevMouse,
            targetPid: pid,
            unminimizedWindow: wasMinimized ? window : nil
        ))
        try requireFront(app, root, window)
        usleep(50_000)
        try body()
        usleep(60_000)
        let restored = runCleanup(fromSignal: false)
        var out: Object = ["ok": true, "mode": "borrowed", "delivered": true, "verified": false]
        if !restored { out["restored"] = false }
        return out
    }

    enum BackgroundAttempt {
        case notDelivered(String)
        case delivered
    }

    func deliver(
        point: CGPoint?,
        extraSuccess: Object = [:],
        background: (CGWindowID) -> BackgroundAttempt,
        foreground: () throws -> Void
    ) throws -> (result: Object, image: CGImage?) {
        if !isAgent || (!silentMode && !quietFocusAvailable) {
            try requireFront(app, root, window)
            usleep(50_000)
            if let pt = point { try requireClear(pt, pid: pid) }
            try foreground()
            return (["ok": true, "mode": "foreground", "delivered": true, "verified": false].merging(extraSuccess) { $1 }, nil)
        }

        try requireNoAuthPrompt()
        var reason: String? = nil
        if !silentMode && (app.isHidden || isMinimized(window)) {
            _ = showPolitely()
            usleep(350_000)
        }
        if wantsReal {
            reason = "需要真实鼠标键盘。"
        } else if app.isHidden {
            reason = "「\(appName)」当前已隐藏，无法投递操作。"
        } else if isMinimized(window) {
            reason = "「\(appName)」窗口已最小化，无法投递操作。"
        } else if let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle) {
            let frame = windowBounds(wid) ?? windowFrame()
            let prevFrontPid = liveFrontPid()
            let wasActive = believesActive(root)
            reason = focusQuietly(wid, hasPopup: !activePopups(wid).isEmpty)
            if reason == nil {
                // Coming into view and getting the focus redraw the window too. Let that finish first, or it
                // would pass for an effect of the action.
                let calm = fastStep ? nil : (justUncovered || !wasActive) ? settle(before: nil, point: nil, wid: wid).image : capture()
                let before = calm.flatMap { sampleVisual($0, axRect: frame, localPoint: point, popups: popupSignature(pid: pid, mainWid: wid, mainRect: frame)) }
                switch background(wid) {
                case .notDelivered(let why):
                    reason = why
                case .delivered:
                    if fastStep {
                        usleep(35_000)
                        var out: Object = ["ok": true, "mode": "background", "delivered": true, "verified": true]
                        if let prevPid = prevFrontPid, prevPid != pid, liveFrontPid() == pid, !restoreFrontApp(pid: prevPid) {
                            out["restored"] = false
                        }
                        return (out.merging(extraSuccess) { $1 }, nil)
                    }
                    let (image, changed) = settle(before: before, point: point, wid: wid)
                    var out: Object = ["ok": true, "mode": "background", "delivered": true, "verified": changed]
                    // An app may bring itself forward when clicked. The user keeps what they were using.
                    if let prevPid = prevFrontPid, prevPid != pid, liveFrontPid() == pid, !restoreFrontApp(pid: prevPid) {
                        out["restored"] = false
                    }
                    if before == nil || image == nil {
                        out["note"] = "操作已送达「\(appName)」，但暂时无法截屏核对结果。不要直接重复这一步，先用 screenshot 查看。"
                    } else if !changed && isFullyCovered(wid) {
                        out["covered"] = true
                        out["note"] = "操作已送达「\(appName)」。窗口被完全挡住，屏幕上也没有空处让它露出一条边，软件可能暂停了刷新，截图也许不是最新的。不要重复这一步；请用户露出窗口的一部分，再用 screenshot 看结果。"
                    } else if !changed {
                        out["note"] = "操作已送达「\(appName)」，但画面没有变化。先看截图，不要直接重复；"
                            + (mayBorrow ? "确认没有生效时，可对这一步加 real:true，等用户停手后用真实鼠标键盘做一次。" : "确认没有生效时，换一种方式再试，例如双击、快捷键或 click_text。")
                    }
                    return (out.merging(extraSuccess) { $1 }, wantsLook ? image : nil)
                }
            }
        } else {
            reason = "未找到「\(appName)」对应的窗口编号。"
        }

        if mayBorrow {
            var res = try borrowForegroundAndRun {
                if let pt = point { try requireClear(pt, pid: pid) }
                try foreground()
            }
            if (res["ok"] as? Bool) == true { res.merge(extraSuccess) { $1 } }
            return (res, nil)
        }
        return ([
            "ok": false,
            "mode": "background",
            "delivered": false,
            "verified": false,
            "needsForeground": true,
            "note": "\(reason ?? "无法在后台执行该操作。") 没有弹出窗口打断用户。请告诉用户先露出这个窗口，或在设置的「电脑控制」里允许等用户停手再切换。",
        ], nil)
    }

    // MARK: - Actions

    func requireKeyboardTarget(hasPopup: Bool = false) throws {
        if !keyboardReachesWindow(root: root, window: window, hasPopup: hasPopup) { try fail("目标窗口不是「\(appName)」当前的焦点窗口，为防止输入到其他窗口已拦截") }
        try requireNotPassword(root, agent: isAgent)
    }

    /// Focus can move while text is being typed. Return is what sends, so look again right before it.
    func mayPressReturn(hasPopup: Bool = false) -> Bool {
        keyboardReachesWindow(root: root, window: window, hasPopup: hasPopup) && !(isAgent && passwordFocused(root))
    }

    /// Whether keys can go to this window now.
    func keyboardProblem(hasPopup: Bool = false) -> String? {
        if !keyboardReachesWindow(root: root, window: window, hasPopup: hasPopup) { return "目标窗口不是「\(appName)」当前的焦点窗口，为防止输入到其他窗口已拦截。" }
        if isAgent && passwordFocused(root) { return "这是密码框，请由用户输入。" }
        return nil
    }

    /// The text went out but Return was held back: say so, or the caller would type it again.
    func withoutSubmit(_ res: Object) -> Object {
        var out = res
        out["ok"] = false
        out["delivered"] = true
        out["verified"] = false
        out["typed"] = true
        out["submitted"] = false
        out["note"] = "文字已输入，但按回车前焦点离开了目标窗口或进入了密码框，未提交。请勿重新输入，先用 screenshot 确认。"
        return out
    }

    /// Whether the text that was just typed shows up in the field at `spot`.
    func appeared(_ value: String, at spot: CGPoint, since before: CGImage?) -> Bool {
        guard let before, let size = windowFrame()?.size,
              let old = rasterizeGray(before, width: before.width, height: before.height) else { return false }
        let point = CGPoint(x: spot.x * CGFloat(before.width) / size.width, y: spot.y * CGFloat(before.height) / size.height)
        let giveUp = Date().addingTimeInterval(1.2)
        var last: CGRect? = nil
        while remainingSeconds() > 1.5 {
            usleep(50_000)
            guard let img = capture(), img.width == before.width, img.height == before.height,
                  let new = rasterizeGray(img, width: img.width, height: img.height) else { return false }
            let area = changedArea(old, new, width: img.width, around: point)
            let late = Date() >= giveUp
            // It has stopped changing, so all of the text is there.
            if let area, area == last || late {
                if let told = reads(value, in: []), !told, !ensureVisionReady(maxWaitSeconds: 0.4) { return false }
                return reads(value, in: lines(in: img, area)) ?? true
            }
            if late { return false }
            last = area
        }
        return false
    }

    // What it shows is still being redrawn.
    if justUncovered && ["screenshot", "click_text"].contains(action) { _ = settle(before: nil, point: nil) }

    if action == "screenshot" {
        let maxD = CGFloat((query["maxDim"] as? Double) ?? 1366)
        let qual = ((query["quality"] as? Double) ?? 62) / 100
        guard let full = captureWindowImage(pid: pid, axRect: winRect, title: currentTitle, maxDim: wantsWords ? .infinity : maxD),
              case let img = scaled(full, maxDim: maxD),
              let b64 = jpegBase64(img, quality: qual) else {
            try fail(CGPreflightScreenCaptureAccess()
                ? "暂时无法截取窗口画面，请稍后重试"
                : "无法截取窗口画面，请在系统设置「隐私与安全性 → 录屏与系统录音」中允许 hsocial")
        }
        let logicalW = Int((winRect?.width ?? CGFloat(img.width)).rounded())
        let logicalH = Int((winRect?.height ?? CGFloat(img.height)).rounded())
        var out: Object = [
            "image": b64,
            "width": logicalW,
            "height": logicalH,
            "imageWidth": img.width,
            "imageHeight": img.height,
            "title": currentTitle,
            "window": index,
        ]
        if isAgent, let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle), isFullyCovered(wid) { out["covered"] = true }
        if let r = winRect {
            out["frame"] = ["x": Int(r.origin.x.rounded()), "y": Int(r.origin.y.rounded()), "w": Int(r.size.width.rounded()), "h": Int(r.size.height.rounded())]
        }
        if wantsWords { unread = (full, winRect?.size ?? CGSize(width: full.width, height: full.height)) }
        try finish(out)
    }

    if action == "raise" {
        if isAgent {
            let shown = showPolitely()
            if shown { endPeeks(pid: pid) } else { keepDrawing(window, pid: pid, title: currentTitle) }
            var out: Object = ["ok": true, "shown": shown, "title": currentTitle]
            if !shown {
                out["note"] = "用户正在使用电脑，没有抢占前台。不需要前台，可以直接继续操作这个窗口。"
                if let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle), isFullyCovered(wid) { out["covered"] = true }
            }
            try finishAction(out)
        }
        if isMinimized(window) {
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        app.activate()
        AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        try finish(["ok": true, "title": currentTitle])
    }

    let origin = winRect?.origin ?? .zero

    func windowPoint(x: Double, y: Double) throws -> CGPoint {
        guard let rect = winRect else { try fail("无法定位窗口坐标") }
        let cx = max(0, min(rect.size.width, CGFloat(x)))
        let cy = max(0, min(rect.size.height, CGFloat(y)))
        return CGPoint(x: rect.origin.x + cx, y: rect.origin.y + cy)
    }

    if action == "click_text" {
        guard let targetText = (query["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !targetText.isEmpty, targetText.count <= 120 else {
            try fail("请提供要点击的文字（1-120 字符）")
        }
        guard CGPreflightScreenCaptureAccess(), acquireCaptureTurn() else {
            try fail("无法识别窗口文字，请在系统设置「隐私与安全性 → 录屏与系统录音」中允许 hsocial")
        }
        guard let wid = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle),
              let mainRect = windowBounds(wid) ?? winRect else {
            try fail("无法定位窗口画面")
        }
        guard ensureVisionReady(maxWaitSeconds: 0.6) else {
            try finishAction([
                "ok": false,
                "delivered": false,
                "verified": false,
                "warming": true,
                "note": "原生文字识别模型正在后台首次预热（仅首次启动需数秒），本次请直接用截图坐标 click_at 点击，稍后即可快速使用 click_text。",
            ])
        }
        let button = (query["button"] as? String) ?? "left"
        let clicks = (query["clicks"] as? Int) ?? 1
        let region = (query["region"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let occurrence = query["occurrence"] as? Int

        let popups = samePidPopups(pid: pid, mainWid: wid, mainRect: mainRect)
        var matched: [OcrItem] = []

        // Guard 1: Popup-first isolation (~35-55ms, immune to duplicate names in the main window).
        if region == nil || region?.lowercased() == "popup" {
            for p in popups.prefix(6) {
                let pBudget = min(0.6, remainingSeconds() - 0.3)
                guard pBudget > 0.1, let pimg = captureSingleWindow(p.wid, budget: pBudget) else { continue }
                matched.append(contentsOf: recognizeScreenTexts(in: pimg, screenRect: p.rect, mainRect: mainRect, query: targetText, inPopup: true))
            }
            matched = deduplicateOcrItems(matched)
        }

        if matched.isEmpty && region?.lowercased() == "popup" {
            try finishAction([
                "ok": false,
                "delivered": false,
                "verified": false,
                "note": popups.isEmpty ? "当前没有打开的弹出菜单或浮层。" : "弹出菜单中未找到「\(targetText)」，请看截图确认。",
            ])
        }

        // Fall back to scanning the main window (pre-cropped to `region` for 2-3x faster OCR).
        if matched.isEmpty {
            let mBudget = min(1.8, remainingSeconds() - 0.4)
            guard mBudget > 0.1, let base = captureSingleWindow(wid, budget: mBudget) else {
                try fail("暂时无法截取窗口画面以识别文字")
            }
            let cropped = cropImageForRegion(base, screenRect: mainRect, region: region)
            let all = recognizeScreenTexts(in: cropped.image, screenRect: cropped.screenRect, mainRect: mainRect, query: targetText, inPopup: false)
                .filter { regionMatches($0, region: region, mainRect: mainRect) }
            matched = deduplicateOcrItems(all)
        }

        guard let bestScore = matched.map(\.score).max() else {
            try finishAction([
                "ok": false,
                "delivered": false,
                "verified": false,
                "note": "画面中未找到文字「\(targetText)」" + (isFullyCovered(wid) ? "（窗口当前被完全挡住，画面可能未刷新）" : "，请看截图确认或改用 click_at"),
            ])
        }

        // Guard 3: Disambiguate ties rather than blind-clicking the wrong duplicate chat/message.
        let topTier = matched
            .filter { $0.score >= bestScore - 6.0 }
            .sorted { abs($0.localY - $1.localY) > 10 ? $0.localY < $1.localY : $0.localX < $1.localX }

        let chosen: OcrItem
        if let occ = occurrence, occ != 0 {
            let idx = occ < 0 ? (topTier.count + occ) : (occ - 1)
            guard topTier.indices.contains(idx) else {
                try finishAction([
                    "ok": false,
                    "delivered": false,
                    "verified": false,
                    "note": "只找到 \(topTier.count) 处「\(targetText)」，超出 occurrence=\(occ) 范围。",
                ])
            }
            chosen = topTier[idx]
        } else if topTier.count > 1 {
            let candidates: [Object] = topTier.prefix(6).map {
                [
                    "text": $0.text,
                    "x": Int($0.localX.rounded()),
                    "y": Int($0.localY.rounded()),
                    "inPopup": $0.inPopup,
                ]
            }
            try finishAction([
                "ok": false,
                "delivered": false,
                "verified": false,
                "ambiguous": true,
                "matches": candidates,
                "note": "画面中有 \(topTier.count) 处匹配「\(targetText)」，为避免误点未执行。请传 region（left/right/top/bottom/popup）或 occurrence（1..\(topTier.count)，-1 表示最下方一条），或直接用 click_at 点击上述坐标。",
            ])
        } else {
            chosen = topTier[0]
        }

        let pt = chosen.screenPt
        let done = try deliver(
            point: pt,
            extraSuccess: [
                "x": Int(chosen.localX.rounded()),
                "y": Int(chosen.localY.rounded()),
                "matchedText": chosen.text,
                "inPopup": chosen.inPopup,
            ],
            background: { mainW in
                let rect = windowBounds(mainW) ?? mainRect
                let target = pointerTarget(pid: pid, mainWid: mainW, mainRect: rect, at: pt)
                postBackgroundClick(pid: pid, wid: target.wid, at: pt, origin: target.origin, button: button, clicks: clicks)
                return .delivered
            },
            foreground: {
                postClick(at: pt, button: button, clicks: clicks)
            }
        )
        try finishAction(done.result, image: done.image)
    }

    if action == "click_at" {
        guard let x = query["x"] as? Double, let y = query["y"] as? Double else { try fail("缺少点击坐标") }
        let button = (query["button"] as? String) ?? "left"
        let clicks = (query["clicks"] as? Int) ?? 1
        let pt = try windowPoint(x: x, y: y)
        let done = try deliver(
            point: pt,
            extraSuccess: ["x": Int(x.rounded()), "y": Int(y.rounded())],
            background: { wid in
                let rect = windowBounds(wid) ?? winRect ?? CGRect(origin: origin, size: .zero)
                let target = pointerTarget(pid: pid, mainWid: wid, mainRect: rect, at: pt)
                postBackgroundClick(pid: pid, wid: target.wid, at: pt, origin: target.origin, button: button, clicks: clicks)
                return .delivered
            },
            foreground: {
                postClick(at: pt, button: button, clicks: clicks)
            }
        )
        try finishAction(done.result, image: done.image)
    }

    if action == "drag" {
        guard let fx = query["fromX"] as? Double, let fy = query["fromY"] as? Double,
              let tx = query["toX"] as? Double, let ty = query["toY"] as? Double else { try fail("缺少拖拽坐标") }
        let from = try windowPoint(x: fx, y: fy)
        let to = try windowPoint(x: tx, y: ty)
        let done = try deliver(
            point: to,
            background: { wid in
                let rect = windowBounds(wid) ?? winRect ?? CGRect(origin: origin, size: .zero)
                let target = pointerTarget(pid: pid, mainWid: wid, mainRect: rect, at: from)
                postBackgroundDrag(pid: pid, wid: target.wid, from: from, to: to, origin: target.origin)
                return .delivered
            },
            foreground: {
                try requireClear(from, pid: pid)
                postDrag(from: from, to: to)
            }
        )
        try finishAction(done.result, image: done.image)
    }

    if action == "scroll" {
        let x = (query["x"] as? Double) ?? Double((winRect?.size.width ?? 400) / 2.0)
        let y = (query["y"] as? Double) ?? Double((winRect?.size.height ?? 300) / 2.0)
        let dy = Int32(max(-1600, min(1600, (query["deltaY"] as? Int) ?? 0)))
        let dx = Int32(max(-1600, min(1600, (query["deltaX"] as? Int) ?? 0)))
        let pt = try windowPoint(x: x, y: y)
        let done = try deliver(
            point: pt,
            background: { wid in
                let rect = windowBounds(wid) ?? winRect ?? CGRect(origin: origin, size: .zero)
                let target = pointerTarget(pid: pid, mainWid: wid, mainRect: rect, at: pt)
                postBackgroundScroll(pid: pid, wid: target.wid, at: pt, origin: target.origin, deltaY: dy, deltaX: dx)
                return .delivered
            },
            foreground: {
                postScroll(at: pt, deltaY: dy, deltaX: dx)
            }
        )
        try finishAction(done.result, image: done.image)
    }

    if action == "key" {
        guard let keyName = query["key"] as? String, !keyName.isEmpty else { try fail("缺少按键参数") }
        let modifiers = (query["modifiers"] as? [String]) ?? []
        guard keyCodeMap[keyName.lowercased()] != nil else { try fail("不支持的按键：\(keyName)") }
        try requireNotPassword(root, agent: isAgent)
        let done = try deliver(
            point: nil,
            background: { wid in
                let hasPopup = !activePopups(wid).isEmpty
                if let problem = keyboardProblem(hasPopup: hasPopup) { return .notDelivered(problem) }
                return postBackgroundKey(pid: pid, keyName: keyName, modifiers: modifiers) ? .delivered : .notDelivered("不支持的按键。")
            },
            foreground: {
                try requireKeyboardTarget(hasPopup: matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle).map { !activePopups($0).isEmpty } ?? false)
                _ = postKey(keyName, modifiers: modifiers)
            }
        )
        try finishAction(done.result, image: done.image)
    }

    if action == "type" && query["index"] == nil {
        guard let value = query["text"] as? String, !value.isEmpty, value.count <= 1000 else {
            try fail("输入文字长度需在 1-1000 字符之间")
        }
        let shouldSubmit = (query["submit"] as? Bool) == true
        var submitHeld = false
        /// Where the click before this went, when it changed nothing.
        let doubt = (query["near"] as? [Double]).flatMap { $0.count == 2 ? CGPoint(x: $0[0], y: $0[1]) : nil }
        /// Then only this much is typed before it is checked: a line break can send, and a tab goes to the next field.
        let opening = String(value.prefix { !$0.isNewline && $0 != "\t" })
        var astray = false
        try requireNotPassword(root, agent: isAgent)
        let done = try deliver(
            point: nil,
            background: { wid in
                let hasPopup = !activePopups(wid).isEmpty
                if let problem = keyboardProblem(hasPopup: hasPopup) { return .notDelivered(problem) }
                if let doubt {
                    let before = capture()
                    postBackgroundUnicodeString(pid: pid, opening)
                    astray = !appeared(opening, at: doubt, since: before)
                    if !astray && opening != value { postBackgroundUnicodeString(pid: pid, String(value.dropFirst(opening.count))) }
                } else {
                    postBackgroundUnicodeString(pid: pid, value)
                }
                if shouldSubmit && !astray {
                    usleep(30_000)
                    if mayPressReturn(hasPopup: !activePopups(wid).isEmpty) { _ = postBackgroundKey(pid: pid, keyName: "return", modifiers: []) } else { submitHeld = true }
                }
                return .delivered
            },
            foreground: {
                let hasPopup = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle).map { !activePopups($0).isEmpty } ?? false
                try requireKeyboardTarget(hasPopup: hasPopup)
                if let doubt {
                    let before = capture()
                    postUnicodeString(opening)
                    astray = !appeared(opening, at: doubt, since: before)
                    if !astray && opening != value { postUnicodeString(String(value.dropFirst(opening.count))) }
                } else {
                    postUnicodeString(value)
                }
                if shouldSubmit && !astray {
                    usleep(30_000)
                    let stillPopup = matchCGWindowID(pid: pid, axRect: winRect, title: currentTitle).map { !activePopups($0).isEmpty } ?? false
                    if mayPressReturn(hasPopup: stillPopup) { _ = postKey("return", modifiers: []) } else { submitHeld = true }
                }
            }
        )
        if astray {
            var out = done.result
            out["ok"] = false
            out["verified"] = false
            out["typed"] = true
            out["submitted"] = false
            out["note"] = "上一步点击后画面没有变化，接着输入的文字也没有出现在点击的位置，所以没有按回车。文字可能进了别的输入框，请先确认它在哪里，不要直接重新输入。"
            try finishAction(out, image: done.image)
        }
        try finishAction(submitHeld ? withoutSubmit(done.result) : done.result, image: done.image)
    }

    // MARK: - Accessibility Tree Inspection (`snapshot`, `click(index)`, `type(index)`)

    var records = [Object]()
    var nodes = [AXUIElement]()
    var nodeFrames = [CGRect?]()
    var remaining = 800

    func visit(_ node: AXUIElement, _ depth: Int) {
        if remaining <= 0 || depth > 16 || records.count >= 240 || remainingSeconds() < 0.8 { return }
        remaining -= 1
        guard belongs(node), label(node, kAXSubroleAttribute) != "AXSecureTextField" else { return }
        let role = label(node, kAXRoleAttribute)
        if ["AXSystemDialog"].contains(role) { return }
        let title = text(node)
        let editable = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role)
        let clickable = [
            "AXButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle",
            "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXTabButton", "AXLink",
            "AXCell", "AXRow", "AXSlider", "AXIncrementor",
        ].contains(role)
        if editable || clickable || !title.isEmpty || role == "AXStaticText" {
            let valStr = (role == "AXStaticText" || editable) ? label(node, kAXValueAttribute, maxLen: 120) : ""
            let name = title.isEmpty ? valStr : title
            let fr = axFrame(node)
            var description: Object = [
                "index": records.count,
                "role": role,
                "label": name,
                "click": clickable,
                "type": editable,
            ]
            if editable && !valStr.isEmpty && valStr != name {
                description["value"] = valStr
            }
            if let f = fr, let wr = winRect {
                description["frame"] = [
                    "x": Int((f.origin.x - wr.origin.x).rounded()),
                    "y": Int((f.origin.y - wr.origin.y).rounded()),
                    "w": Int(f.size.width.rounded()),
                    "h": Int(f.size.height.rounded()),
                ]
            }
            records.append(description)
            nodes.append(node)
            nodeFrames.append(fr)
        }
        for child in ((attribute(node, kAXChildrenAttribute) as? [AXUIElement]) ?? []).prefix(120) {
            visit(child, depth + 1)
        }
    }

    visit(window, 0)

    if action == "snapshot" {
        var out: Object = ["elements": records, "title": currentTitle, "window": index]
        if let wr = winRect {
            out["frame"] = ["x": Int(wr.origin.x.rounded()), "y": Int(wr.origin.y.rounded()), "w": Int(wr.size.width.rounded()), "h": Int(wr.size.height.rounded())]
        }
        try finish(out)
    }

    let expected = (query["expected"] as? Object) ?? [:]
    let alike = records.indices.filter {
        (expected["role"] as? String) == (records[$0]["role"] as? String) && (expected["label"] as? String) == (records[$0]["label"] as? String)
    }
    let asked = (query["index"] as? Int).flatMap { alike.contains($0) ? $0 : nil }
    let found: Int?
    if (query["moved"] as? Bool) == true {
        // Earlier steps of the same batch may have moved things, and a number can now belong to another row. A name
        // that only one control has is safe. A field without one still counts while it is where it was.
        let named = alike.count == 1 && !((expected["label"] as? String) ?? "").isEmpty
        let inPlace = action == "type" && asked.map { NSDictionary(dictionary: (records[$0]["frame"] as? Object) ?? [:]).isEqual(to: (expected["frame"] as? Object) ?? ["": 0]) } == true
        found = named ? alike[0] : inPlace ? asked : nil
    } else {
        found = asked
    }
    guard let n = found else { try fail("控件已变化，请重新读取窗口") }

    let node = nodes[n]
    let nodeRect = nodeFrames[n]

    if action == "click", records[n]["click"] as? Bool == true {
        let prevFrontPid = liveFrontPid()
        let axErr = AXUIElementPerformAction(node, kAXPressAction as CFString)
        if axErr == .success {
            var restored = true
            if silentMode, let prevPid = prevFrontPid, prevPid != pid, liveFrontPid() == pid {
                restored = restoreFrontApp(pid: prevPid)
            }
            var out: Object = ["ok": true, "mode": "ax", "delivered": true, "verified": true]
            if !restored { out["restored"] = false }
            try finishAction(out)
        }
        if axErr == .cannotComplete {
            var restored = true
            if silentMode, let prevPid = prevFrontPid, prevPid != pid, liveFrontPid() == pid {
                restored = restoreFrontApp(pid: prevPid)
            }
            var out: Object = [
                "ok": true,
                "mode": "ax",
                "delivered": true,
                "verified": false,
                "note": "AX 点击返回 cannotComplete，操作可能已触发；为避免重复点击未补发坐标点击，请用 screenshot 确认。",
            ]
            if !restored { out["restored"] = false }
            try finishAction(out)
        }
        let definitiveFailure: Set<AXError> = [.actionUnsupported, .notImplemented, .attributeUnsupported, .illegalArgument, .invalidUIElement]
        guard definitiveFailure.contains(axErr), let nr = nodeRect else {
            try fail("控件不支持点击（AX 错误码 \(axErr.rawValue)）")
        }
        let pt = CGPoint(x: nr.midX, y: nr.midY)
        let done = try deliver(
            point: pt,
            background: { wid in
                postBackgroundClick(pid: pid, wid: wid, at: pt, origin: origin, button: "left", clicks: 1)
                return .delivered
            },
            foreground: {
                postClick(at: pt, button: "left", clicks: 1)
            }
        )
        try finishAction(done.result, image: done.image)
    } else if action == "type", records[n]["type"] as? Bool == true,
              let value = query["text"] as? String, !value.isEmpty, value.count <= 1000 {
        let shouldSubmit = (query["submit"] as? Bool) == true
        if isAgent && label(node, kAXSubroleAttribute) == "AXSecureTextField" {
            try fail("这是密码框，请由用户输入")
        }
        try requireNotPassword(root, agent: isAgent)
        let prevFrontPid = liveFrontPid()
        func nodeValue() -> String { (attribute(node, kAXValueAttribute) as? String) ?? "" }
        func squashed(_ s: String) -> String { String(s.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) }) }
        func nodeHasFocus() -> Bool {
            guard let el = attribute(root, kAXFocusedUIElementAttribute) else { return false }
            return CFEqual(el, node)
        }
        let valueBefore = nodeValue()
        _ = AXUIElementSetAttributeValue(node, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let axErr = AXUIElementSetAttributeValue(node, kAXSelectedTextAttribute as CFString, value as CFString)
        if axErr == .success {
            var restored = true
            if silentMode, let prevPid = prevFrontPid, prevPid != pid, liveFrontPid() == pid {
                restored = restoreFrontApp(pid: prevPid)
            }
            var verifiedTyped = false
            for attempt in 0..<4 {
                if attempt > 0 { usleep(80_000) }
                let now = nodeValue()
                verifiedTyped = now != valueBefore && squashed(now).contains(squashed(value))
                if verifiedTyped || remainingSeconds() < 1.5 { break }
            }
            if !shouldSubmit {
                var out: Object = ["ok": true, "mode": "ax", "typed": true, "submitted": false, "delivered": true, "verified": verifiedTyped]
                if !restored { out["restored"] = false }
                try finishAction(out)
            }
            if !verifiedTyped {
                var out: Object = [
                    "ok": false, "mode": "ax", "delivered": true, "verified": false, "submitted": false,
                    "note": "已向控件写入文字，但读回的内容中没有找到，未按回车。请勿直接重试，先用 screenshot 确认输入框内容。",
                ]
                if !restored { out["restored"] = false }
                try finishAction(out)
            }
            var submitHeld = false
            doneSoFar = "（文字已写入输入框，尚未提交，请勿重新输入）"
            let submit = try deliver(
                point: nil,
                background: { _ in
                    guard nodeHasFocus() && mayPressReturn() else {
                        return .notDelivered("文字已写入控件，但目标控件/窗口当前不是焦点，已拦截回车避免误提交。")
                    }
                    return postBackgroundKey(pid: pid, keyName: "return", modifiers: []) ? .delivered : .notDelivered("无法发送回车")
                },
                foreground: {
                    _ = AXUIElementSetAttributeValue(node, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    usleep(50_000)
                    if nodeHasFocus() && mayPressReturn() { _ = postKey("return", modifiers: []) } else { submitHeld = true }
                }
            )
            var submitRes = submitHeld ? withoutSubmit(submit.result) : submit.result
            submitRes["typed"] = true
            submitRes["submitted"] = !submitHeld && (submitRes["delivered"] as? Bool) == true
            if !restored { submitRes["restored"] = false }
            try finishAction(submitRes, image: submit.image)
        }
        guard let nr = nodeRect else { try fail("此控件不支持插入文字，请手动输入") }
        var submitHeld = false
        let pt = CGPoint(x: nr.midX, y: nr.midY)
        let done = try deliver(
            point: pt,
            background: { wid in
                if let problem = keyboardProblem() { return .notDelivered(problem) }
                postBackgroundClick(pid: pid, wid: wid, at: pt, origin: origin, button: "left", clicks: 1)
                usleep(40_000)
                if isAgent && passwordFocused(root) { return .notDelivered("这是密码框，请由用户输入。") }
                postBackgroundUnicodeString(pid: pid, value)
                if shouldSubmit {
                    usleep(30_000)
                    if mayPressReturn() { _ = postBackgroundKey(pid: pid, keyName: "return", modifiers: []) } else { submitHeld = true }
                }
                return .delivered
            },
            foreground: {
                postClick(at: pt, button: "left", clicks: 1)
                usleep(40_000)
                try requireKeyboardTarget()
                postUnicodeString(value)
                if shouldSubmit {
                    usleep(30_000)
                    if mayPressReturn() { _ = postKey("return", modifiers: []) } else { submitHeld = true }
                }
            }
        )
        try finishAction(submitHeld ? withoutSubmit(done.result) : done.result, image: done.image)
    } else {
        try fail("不支持的操作")
    }
}

func executeRequest(_ query: Object) -> Object {
    let budget = min(13.5, max(2.0, (query["budgetSeconds"] as? Double) ?? 11.5))
    processDeadline = Date().addingTimeInterval(budget)
    doneSoFar = ""
    unread = nil
    defer { releaseCaptureTurn() }
    do {
        try handleRequest(query)
    } catch RequestExit.response(let out) {
        _ = runCleanup(fromSignal: false)
        return out
    } catch {
        _ = runCleanup(fromSignal: false)
        return ["error": error.localizedDescription]
    }
}

// MARK: - Entrypoint (One-Shot JSON vs Persistent `--daemon` NDJSON)

if isDaemonMode {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    prewarmVisionAsync()
    let worker = DispatchQueue(label: "studio.honesttai.hsocial.workspace-control.worker", qos: .userInitiated)
    let outLock = NSLock()
    let reading = DispatchQueue(label: "studio.honesttai.hsocial.workspace-control.reading", qos: .userInitiated, attributes: .concurrent)
    /// Held while a request runs: a window must not go back in the middle of a step.
    let requestLock = NSLock()
    // An agent can turn to other work without ending its turn. Its windows go back all the same.
    let idle = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
    idle.setEventHandler { requestLock.withLock { endPeeks() } }
    idle.resume()
    // The user turned to an app whose window was moved, and finds it where they left it. An app that only came
    // forward by itself during a step is sent back by that step.
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { note in
        guard let pid = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier else { return }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.3) {
            requestLock.withLock { if liveFrontPid() == pid { endPeeks(pid: pid) } }
        }
    }

    func writeLine(_ obj: Object) {
        guard var bytes = try? JSONSerialization.data(withJSONObject: obj) else { return }
        bytes.append(0x0A)
        outLock.lock()
        FileHandle.standardOutput.write(bytes)
        outLock.unlock()
    }

    worker.async {
        var buffer = Data()
        let stdinFd = STDIN_FILENO
        var chunk = [UInt8](repeating: 0, count: 16_384)
        while true {
            let n = Darwin.read(stdinFd, &chunk, chunk.count)
            if n <= 0 { break }
            buffer.append(chunk, count: n)
            while let nl = buffer.firstIndex(of: 0x0A) {
                let lineData = Data(buffer[..<nl])
                buffer.removeSubrange(...nl)
                if lineData.isEmpty { continue }
                guard lineData.count < 131_072,
                      let req = (try? JSONSerialization.jsonObject(with: lineData)) as? Object else {
                    writeLine(["error": "无效请求"])
                    continue
                }
                let reqId = req["id"]
                if (req["agent"] as? Bool) == true { idle.schedule(deadline: .now() + 45) }
                let res = requestLock.withLock { executeRequest(req) }
                func answer(_ res: Object) {
                    var envelope: Object = ["result": res]
                    if let reqId { envelope["id"] = reqId }
                    writeLine(envelope)
                }
                if let picture = unread { reading.async { answer(withWords(res, picture)) } } else { answer(res) }
            }
        }
        TargetInputShield.shared.unlockSync()
        _ = runCleanup(fromSignal: false)
        endPeeks()
        reading.sync(flags: .barrier) {}
        Darwin._exit(0)
    }

    app.run()
} else {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    var out: Object
    if data.count < 131_072, let query = (try? JSONSerialization.jsonObject(with: data)) as? Object {
        out = executeRequest(query)
        if let picture = unread { out = withWords(out, picture) }
    } else {
        out = ["error": "无效请求"]
    }
    if let bytes = try? JSONSerialization.data(withJSONObject: out) {
        FileHandle.standardOutput.write(bytes)
    }
    endPeeks()
    exit(0)
}
