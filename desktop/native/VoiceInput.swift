import AVFoundation
import Foundation
import Speech

private let emitQueue = DispatchQueue(label: "studio.honesttai.hsocial.voice.emit")

private func emit(_ payload: [String: Any]) {
  emitQueue.sync {
    guard JSONSerialization.isValidJSONObject(payload),
      let data = try? JSONSerialization.data(withJSONObject: payload, options: [])
    else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
    fflush(stdout)
  }
}

private func micAuthString(_ status: AVAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "unknown"
  }
}

private func speechAuthString(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "unknown"
  }
}

private func isAsciiWordChar(_ ch: Character) -> Bool {
  guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
  return CharacterSet.alphanumerics.contains(scalar) && scalar.isASCII
}

private func joinTranscript(_ prefix: String, _ segment: String) -> String {
  let a = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
  let b = segment.trimmingCharacters(in: .whitespacesAndNewlines)
  if a.isEmpty { return b }
  if b.isEmpty { return a }
  if let last = a.last, let first = b.first, isAsciiWordChar(last) && isAsciiWordChar(first) {
    return "\(a) \(b)"
  }
  return "\(a)\(b)"
}

private func copyAudioBuffer(_ src: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
  guard let dst = AVAudioPCMBuffer(pcmFormat: src.format, frameCapacity: src.frameLength) else { return nil }
  dst.frameLength = src.frameLength
  let chCount = Int(src.format.channelCount)
  if let srcCh = src.floatChannelData, let dstCh = dst.floatChannelData {
    let bytes = Int(src.frameLength) * MemoryLayout<Float>.size
    for c in 0..<chCount {
      memcpy(dstCh[c], srcCh[c], bytes)
    }
    return dst
  }
  return nil
}

private final class VoiceStreamEngine {
  private let audioEngine = AVAudioEngine()
  private let recognizer: SFSpeechRecognizer
  private let localeId: String
  private let continuousMode: Bool

  private let stateLock = NSLock()
  private var activeRequest: SFSpeechAudioBufferRecognitionRequest?
  private var activeTask: SFSpeechRecognitionTask?
  private var preRollBuffers: [AVAudioPCMBuffer] = []
  private var taskGeneration: Int = 0
  private var committedText: String = ""
  private var currentSegment: String = ""
  private var paused: Bool = false
  private var stopping: Bool = false
  private var tapInstalled: Bool = false
  private var lastLevelAt: TimeInterval = 0
  private var emittedIdleLevel: Bool = true
  private var noiseFloorRms: Double = 0.008
  private var calibrationFrames: Int = 0
  private var lastVoiceAt: TimeInterval = 0
  private var taskStartedAt: TimeInterval = 0
  private var taskHasTranscript: Bool = false
  private var consecutiveErrors: Int = 0

  init(recognizer: SFSpeechRecognizer, localeId: String, continuousMode: Bool) {
    self.recognizer = recognizer
    self.localeId = localeId
    self.continuousMode = continuousMode
  }

  func start() {
    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      emit([
        "type": "error",
        "code": "NO_INPUT_DEVICE",
        "message": "未检测到可用的麦克风输入设备，请检查音频输入连接",
      ])
      exit(0)
    }

    // 4096-frame tap (~11 callbacks/sec at 48kHz) keeps continuous standby CPU under 0.5%.
    inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
      self?.handleAudioBuffer(buffer)
    }
    tapInstalled = true

    audioEngine.prepare()
    do {
      try audioEngine.start()
    } catch {
      cleanupAudio()
      emit([
        "type": "error",
        "code": "AUDIO_START_FAILED",
        "message": "无法启动麦克风音频采集：\(error.localizedDescription)",
      ])
      exit(0)
    }

    if !continuousMode {
      startRecognitionTask(replayPreRoll: false)
    }
    emit([
      "type": "ready",
      "locale": localeId,
      "continuous": continuousMode,
      "onDevice": recognizer.supportsOnDeviceRecognition,
    ])
  }

  private func computeLevels(_ buffer: AVAudioPCMBuffer) -> (Double, [Double]) {
    let frames = Int(buffer.frameLength)
    guard frames > 0, let channelData = buffer.floatChannelData else {
      return (0.0, [0.06, 0.06, 0.06, 0.06, 0.06])
    }
    let samples = channelData[0]
    var totalSq: Float = 0
    let barCount = 5
    let sliceLen = max(1, frames / barCount)
    var sliceRmsList: [Double] = []
    sliceRmsList.reserveCapacity(barCount)

    for b in 0..<barCount {
      let start = b * sliceLen
      let end = b == barCount - 1 ? frames : min(frames, start + sliceLen)
      if start >= end {
        sliceRmsList.append(0.0)
        continue
      }
      var sumSq: Float = 0
      for i in start..<end {
        let s = samples[i]
        sumSq += s * s
      }
      totalSq += sumSq
      sliceRmsList.append(Double(sqrt(sumSq / Float(end - start))))
    }

    let rms = Double(sqrt(totalSq / Float(frames)))
    // Adaptive ambient noise floor: skip frame 0 mic ramp-up, track down quickly & up gently during ambient room noise.
    calibrationFrames += 1
    if calibrationFrames == 2 {
      noiseFloorRms = min(0.025, max(0.003, rms))
    } else if calibrationFrames > 2 {
      if rms < noiseFloorRms {
        noiseFloorRms = noiseFloorRms * 0.85 + rms * 0.15
      } else if rms < 0.025 {
        noiseFloorRms = noiseFloorRms * 0.96 + rms * 0.04
      }
    }
    let gate = noiseFloorRms * 1.35 + 0.003
    let netRms = max(0.0, rms - gate)
    let level = netRms <= 0 ? 0.0 : min(1.0, pow(netRms * 18.0, 0.72))

    let bars = sliceRmsList.map { sRms -> Double in
      let net = max(0.0, sRms - gate)
      let mapped = net <= 0 ? 0.06 : min(1.0, max(0.06, pow(net * 19.0, 0.72)))
      return (mapped * 1000).rounded() / 1000
    }
    return ((level * 1000).rounded() / 1000, bars)
  }

  private func handleAudioBuffer(_ buffer: AVAudioPCMBuffer) {
    let now = ProcessInfo.processInfo.systemUptime
    let (level, bars) = computeLevels(buffer)

    stateLock.lock()
    if stopping || paused {
      stateLock.unlock()
      return
    }
    let req = activeRequest
    let isContinuous = continuousMode
    if level >= 0.055 {
      lastVoiceAt = now
    }

    var shouldWakeRecognizer = false
    var shouldSleepRecognizer = false

    if let req {
      req.append(buffer)
      // In continuous Sky mode, put SFSpeechRecognizer back to 0% CPU standby after 4.5s of pure silence.
      if isContinuous && !taskHasTranscript && (now - taskStartedAt) > 4.5 && (now - lastVoiceAt) > 4.2 {
        shouldSleepRecognizer = true
      }
    } else if isContinuous {
      if let copy = copyAudioBuffer(buffer) {
        preRollBuffers.append(copy)
        if preRollBuffers.count > 5 { preRollBuffers.removeFirst(preRollBuffers.count - 5) }
      }
      if level >= 0.065 {
        shouldWakeRecognizer = true
      }
    }
    stateLock.unlock()

    if shouldWakeRecognizer {
      DispatchQueue.main.async { [weak self] in
        self?.startRecognitionTask(replayPreRoll: true)
      }
    } else if shouldSleepRecognizer {
      DispatchQueue.main.async { [weak self] in
        self?.endRecognitionTaskToStandby()
      }
    }

    // Zero-IPC silence gate: suppress level frames while room is silent; throttle active voice to ~10 Hz.
    if level < 0.035 {
      if !emittedIdleLevel && (now - lastLevelAt) >= 0.12 {
        emittedIdleLevel = true
        lastLevelAt = now
        emit(["type": "level", "level": 0.0, "bars": [0.06, 0.06, 0.06, 0.06, 0.06]])
      }
      return
    }
    if (now - lastLevelAt) < 0.095 { return }
    emittedIdleLevel = false
    lastLevelAt = now
    emit(["type": "level", "level": level, "bars": bars])
  }

  private func endRecognitionTaskToStandby() {
    stateLock.lock()
    let req = activeRequest
    let task = activeTask
    activeRequest = nil
    activeTask = nil
    taskGeneration += 1
    taskHasTranscript = false
    stateLock.unlock()

    req?.endAudio()
    task?.cancel()
  }

  func pause() {
    stateLock.lock()
    if stopping || paused {
      stateLock.unlock()
      return
    }
    paused = true
    let req = activeRequest
    let task = activeTask
    activeRequest = nil
    activeTask = nil
    preRollBuffers.removeAll(keepingCapacity: false)
    committedText = ""
    currentSegment = ""
    taskGeneration += 1
    taskHasTranscript = false
    emittedIdleLevel = true
    stateLock.unlock()

    req?.endAudio()
    task?.cancel()
    if audioEngine.isRunning {
      audioEngine.pause()
    }
    emit(["type": "paused"])
  }

  func resume() {
    stateLock.lock()
    if stopping || !paused {
      stateLock.unlock()
      return
    }
    paused = false
    committedText = ""
    currentSegment = ""
    preRollBuffers.removeAll(keepingCapacity: false)
    taskHasTranscript = false
    lastVoiceAt = ProcessInfo.processInfo.systemUptime
    stateLock.unlock()

    do {
      if !audioEngine.isRunning {
        try audioEngine.start()
      }
      if !continuousMode {
        startRecognitionTask(replayPreRoll: false)
      }
      emit(["type": "resumed"])
    } catch {
      emit([
        "type": "error",
        "code": "AUDIO_RESUME_FAILED",
        "message": "无法恢复麦克风采集：\(error.localizedDescription)",
      ])
      stop()
    }
  }

  private func startRecognitionTask(replayPreRoll: Bool) {
    stateLock.lock()
    guard !stopping, !paused else {
      stateLock.unlock()
      return
    }
    if replayPreRoll && activeRequest != nil {
      stateLock.unlock()
      return
    }
    taskGeneration += 1
    let gen = taskGeneration
    let prevReq = activeRequest
    let prevTask = activeTask
    let roll = replayPreRoll ? preRollBuffers : []
    preRollBuffers.removeAll(keepingCapacity: true)

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    req.taskHint = .dictation
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    for buf in roll {
      req.append(buf)
    }
    activeRequest = req
    taskStartedAt = ProcessInfo.processInfo.systemUptime
    taskHasTranscript = false
    stateLock.unlock()

    prevReq?.endAudio()
    prevTask?.cancel()

    let task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self else { return }
        self.stateLock.lock()
        let active = !self.stopping && !self.paused && self.taskGeneration == gen
        self.stateLock.unlock()
        guard active else { return }

        if let result = result {
          self.consecutiveErrors = 0
          let seg = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !seg.isEmpty {
            self.stateLock.lock()
            self.taskHasTranscript = true
            self.lastVoiceAt = ProcessInfo.processInfo.systemUptime
            self.stateLock.unlock()
          }
          self.currentSegment = seg
          let combined = joinTranscript(self.committedText, seg)
          emit([
            "type": "transcript",
            "text": combined,
            "segment": seg,
            "isFinal": result.isFinal,
          ])
          if result.isFinal {
            self.committedText = combined
            self.currentSegment = ""
            if self.continuousMode && combined.isEmpty {
              self.endRecognitionTaskToStandby()
            } else {
              self.startRecognitionTask(replayPreRoll: false)
            }
            return
          }
        }

        if let error = error as NSError? {
          if !self.currentSegment.isEmpty {
            self.committedText = joinTranscript(self.committedText, self.currentSegment)
            self.currentSegment = ""
          }
          let isBenignRotation =
            error.domain == "kAFAssistantErrorDomain"
            || error.code == 1110
            || error.code == 203
            || error.code == 216
            || error.code == 209
          if isBenignRotation {
            if self.continuousMode && self.committedText.isEmpty {
              // Drop back to zero-CPU standby until user speaks again.
              self.endRecognitionTaskToStandby()
            } else {
              DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self = self else { return }
                self.stateLock.lock()
                let stillActive = !self.stopping && !self.paused && self.taskGeneration == gen
                self.stateLock.unlock()
                if stillActive { self.startRecognitionTask(replayPreRoll: false) }
              }
            }
            return
          }
          if self.consecutiveErrors < 2 {
            self.consecutiveErrors += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
              self?.startRecognitionTask(replayPreRoll: false)
            }
            return
          }
          emit([
            "type": "error",
            "code": "RECOGNIZER_ERROR",
            "message": "语音识别中断：\(error.localizedDescription)",
          ])
          self.stop()
        }
      }
    }

    stateLock.lock()
    if taskGeneration == gen {
      activeTask = task
    } else {
      task.cancel()
    }
    stateLock.unlock()
  }

  private func cleanupAudio() {
    stateLock.lock()
    let req = activeRequest
    let task = activeTask
    activeRequest = nil
    activeTask = nil
    preRollBuffers.removeAll(keepingCapacity: false)
    stateLock.unlock()

    req?.endAudio()
    task?.cancel()
    if tapInstalled {
      audioEngine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.reset()
  }

  func stop() {
    stateLock.lock()
    if stopping {
      stateLock.unlock()
      return
    }
    stopping = true
    stateLock.unlock()

    let finalCombined = joinTranscript(committedText, currentSegment)
    if !currentSegment.isEmpty {
      emit([
        "type": "transcript",
        "text": finalCombined,
        "segment": currentSegment,
        "isFinal": true,
      ])
    }
    cleanupAudio()
    emit(["type": "stopped"])
    exit(0)
  }
}

private func resolveRecognizer(preferredLocale: String) -> (SFSpeechRecognizer, String)? {
  let candidates = [preferredLocale, "zh-CN", Locale.current.identifier, "en-US"]
  var seen = Set<String>()
  for id in candidates where !id.isEmpty && !seen.contains(id) {
    seen.insert(id)
    if let rec = SFSpeechRecognizer(locale: Locale(identifier: id)), rec.isAvailable {
      return (rec, id)
    }
  }
  for id in candidates {
    if let rec = SFSpeechRecognizer(locale: Locale(identifier: id)) {
      return (rec, id)
    }
  }
  return nil
}

let args = CommandLine.arguments
if args.contains("--status") {
  let mic = micAuthString(AVCaptureDevice.authorizationStatus(for: .audio))
  let speech = speechAuthString(SFSpeechRecognizer.authorizationStatus())
  emit([
    "ok": true,
    "supported": true,
    "microphone": mic,
    "speech": speech,
  ])
  exit(0)
}

var requestedLocale = "zh-CN"
if let idx = args.firstIndex(of: "--locale"), idx + 1 < args.count {
  let val = args[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
  if !val.isEmpty { requestedLocale = val }
}
let continuousMode = args.contains("--continuous")

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
private var engineRef: VoiceStreamEngine?

let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSrc.setEventHandler {
  if let eng = engineRef { eng.stop() } else { exit(0) }
}
sigIntSrc.resume()

let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSrc.setEventHandler {
  if let eng = engineRef { eng.stop() } else { exit(0) }
}
sigTermSrc.resume()

DispatchQueue.global(qos: .utility).async {
  while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let action = obj["action"] as? String
    else { continue }
    if action == "stop" {
      DispatchQueue.main.async {
        if let eng = engineRef { eng.stop() } else { exit(0) }
      }
      return
    } else if action == "pause" {
      DispatchQueue.main.async { engineRef?.pause() }
    } else if action == "resume" {
      DispatchQueue.main.async { engineRef?.resume() }
    }
  }
  // Parent closed stdin — immediately tear down microphone
  DispatchQueue.main.async {
    if let eng = engineRef { eng.stop() } else { exit(0) }
  }
}

AVCaptureDevice.requestAccess(for: .audio) { micGranted in
  DispatchQueue.main.async {
    guard micGranted else {
      emit([
        "type": "error",
        "code": "MIC_DENIED",
        "message": "未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 hsocial",
      ])
      exit(0)
    }
    SFSpeechRecognizer.requestAuthorization { speechStatus in
      DispatchQueue.main.async {
        guard speechStatus == .authorized else {
          emit([
            "type": "error",
            "code": "SPEECH_DENIED",
            "message": "未获得语音识别权限，请在「系统设置 → 隐私与安全性 → 语音识别」中允许 hsocial",
          ])
          exit(0)
        }
        guard let (recognizer, actualLocale) = resolveRecognizer(preferredLocale: requestedLocale) else {
          emit([
            "type": "error",
            "code": "UNAVAILABLE",
            "message": "当前系统语音识别服务暂不可用",
          ])
          exit(0)
        }
        let eng = VoiceStreamEngine(recognizer: recognizer, localeId: actualLocale, continuousMode: continuousMode)
        engineRef = eng
        eng.start()
      }
    }
  }
}

RunLoop.main.run()
