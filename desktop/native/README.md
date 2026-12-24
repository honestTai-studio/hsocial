# Native helpers

Small programs that do what Node.js cannot. The bridge starts them, talks over stdin and stdout, and ends them.
They hold no keys and open no network connections.

| Helper | macOS | Windows |
| --- | --- | --- |
| Remote desktop (this computer is viewed and controlled) | `RemoteDesktop.swift` | `remote-desktop-win/` (Rust) |
| Computer control (agents use apps) | `WorkspaceControl.swift` | to do, after remote desktop |
| Voice input | `VoiceInput.swift` | not needed, the web speech API is used |
| iOS simulator | `SimulatorStream.m` | not possible, Xcode only |

Viewing *another* computer needs no helper and already works on Windows.

# Remote desktop on Windows

`RemoteDesktop.swift` is the reference. The Windows helper is a drop-in replacement: same process, same bytes.
The transport, encryption, permissions, bitrate control and all viewers (desktop and iPhone) stay as they are.

## Process

- One process per viewer. Started without arguments, without a console window. `stderr` is ignored.
- **stdin**: UTF-8, one JSON command per line. End of input means the session is over: release every held key and
  button, then exit. The bridge kills the process 1.5 s later.
- **stdout**: packets of `[u32 length][u8 type][payload]`, big endian. `length` counts the type byte and the payload.
  Set stdout to binary mode, write each packet whole and under a lock, and never print anything else.
- Exit when stdout is closed.

## Packets to the bridge

**Type 1, a picture:**

| Offset in payload | Field |
| --- | --- |
| 0 | `u8` 1 for a key frame, else 0 |
| 1 | `u32` sequence number, starting at 1, +1 for each picture sent to the encoder |
| 5 | `u16` width in pixels |
| 7 | `u16` height in pixels |
| 9 | `u16` length of the avcC record, 0 unless it is a key frame |
| 11 | avcC record (`AVCDecoderConfigurationRecord`), then the picture in AVCC format |

AVCC means each NAL unit follows its 4-byte big-endian length. Media Foundation delivers Annex B (start codes), so
convert it: replace start codes by lengths, take SPS and PPS out of the stream and build the avcC record from them.

**Type 2, JSON:**

```jsonc
// After every start or change of display. cursor is 0..1 within the display.
{"type":"info","display":1,"width":1920,"height":1080,"cursor":{"x":0.5,"y":0.5},
 "displays":[{"id":1,"name":"DELL U2723","width":1920,"height":1080,"main":true}]}
// Answer to a clipboard command. change is a number that grows with every copy (GetClipboardSequenceNumber).
{"type":"clipboard","id":3,"text":"...","change":41}
// Last packet before exiting because something is wrong.
{"type":"ended","code":"capture","message":"..."}
```

`code` is one of `no_display`, `capture`, `encoder`, `stopped`, `screen_permission`, `input_permission`. The viewer does
not retry `no_display`, `encoder`, `stopped` and the two permission codes. The message is shown to the user, in Chinese.

## Commands from the bridge

| Command | Meaning |
| --- | --- |
| `{"op":"start","fps":60,"maxSize":2560,"bitrate":12000000,"window":5,"display":1}` | Always first. `display` is optional; without it or if unknown, use the main one |
| `{"op":"rate","bitrate":n,"window":n}` | New limits, without restarting the encoder |
| `{"op":"configure","display":n,"maxSize":n,"bitrate":n,"window":n}` | Restart capture with these. All fields optional |
| `{"op":"ack","seq":n}` | The viewer has shown everything up to `n` |
| `{"op":"keyframe"}` | Send a key frame next, from the last picture if nothing moves |
| `{"op":"clipboard","id":n,"text":"..."}` | With `text`: put it on the clipboard. Always answer; `text` in the answer is empty after a write |
| `{"op":"input","events":[...]}` | See below |

Limits: `maxSize` 640–3840 (longest side; keep the aspect ratio, even width and height), `fps` 10–60,
`bitrate` 200 000–80 000 000, `window` 1–20.

## Input events

`x` and `y` are 0..1 within the shown display. Clamp them.

| Event | Fields |
| --- | --- |
| `move` | `x`, `y` |
| `down`, `up` | `x`, `y`, `button` (0 left, 1 right, 2 middle), `clicks` (1–3) |
| `wheel` | `dx`, `dy` in pixels, positive is right and down |
| `key` | `code` (DOM `KeyboardEvent.code`, e.g. `KeyA`, `ArrowUp`), `down` |
| `text` | `text`, up to 4000 characters, any script; `\n` is Enter |
| `release` | Release every held key and button |

- Use `SendInput`. Mouse: `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`, 0..65535 over the whole virtual desktop.
  Windows counts clicks by itself, so `clicks` can be ignored. Wheel: 120 units are one notch, about 100 pixels;
  carry the remainder over, or slow scrolling does nothing.
- Keys: send scan codes (`KEYEVENTF_SCANCODE`, plus `KEYEVENTF_EXTENDEDKEY` for arrows, Home, End, right Ctrl and Alt, …),
  so shortcuts work with every keyboard layout. Text: `KEYEVENTF_UNICODE`, both halves of a surrogate pair together.
- **Command and Ctrl**: viewers send shortcuts as `Meta` (copy is `MetaLeft`+`KeyC`), and a Windows viewer already swaps its
  own Ctrl and Win for that. So the Windows helper swaps back: `Meta*` presses Ctrl and `Control*` presses the Win key.
- Only release what this process pressed.

## Rules that keep it fast

These matter more than the choice of API. See `Streamer` in `RemoteDesktop.swift`.

1. Never queue pictures. Keep only the newest one, and encode it when `seq - acked < window`.
2. If the encoder drops a picture, treat its number as acknowledged; otherwise the stream stalls for good.
   If encoding failed, make the next picture a key frame.
3. No B-frames, no look-ahead, a very long key frame interval. The connection is reliable, so key frames are only needed
   at the start, on request and after a change of size.
4. When the screen rests for 120 ms and everything is acknowledged, send the last picture again, up to 4 times. This
   sharpens text after movement.
5. Do not draw the mouse pointer into the picture. The viewer draws its own.

## Suggested APIs

- Capture: DXGI Desktop Duplication (whole display, no yellow border, reports when nothing changed). Windows Graphics
  Capture as a fallback. Handle `DXGI_ERROR_ACCESS_LOST` (resolution change, UAC, full-screen games) by starting again;
  give up with `capture` after several failures in a row.
- Encoding: Media Foundation H.264 hardware transform with `CODECAPI_AVLowLatencyMode`, set the bitrate with
  `CODECAPI_AVEncCommonMeanBitRate` while running, request key frames with `CODECAPI_AVEncVideoForceKeyFrame`. Fall back to the
  software encoder. High profile, BT.709 video range, NV12 input converted on the GPU.
- Per-monitor DPI awareness v2, or coordinates are wrong on scaled displays.
- `SetThreadExecutionState` keeps the display awake.
- Rust with the `windows` crate fits this repository: the Tauri app already needs Rust, and nothing has to be installed on
  the user's computer.

Known limits to tell the user about rather than work around: the UAC prompt, the lock screen and windows running as
administrator cannot be seen or controlled by a normal process. Do not ask for administrator rights.

## Wiring

- `bridge/remote-desktop.mjs`: `startHelper()` starts the right file per platform (`remote-desktop.exe` next to the packaged
  bridge; pass `SystemRoot`, `TEMP` and `LOCALAPPDATA`, set `windowsHide`), and `DesktopHost.supported` includes `win32`.
  The text "目前需要 macOS" changes with it.
- `scripts/pack-runtime.mjs`: build the helper on Windows like the Swift ones on macOS, and check that it starts.
- Phones and computers show the button by themselves once `remote.status` reports `desktop.supported`.

## Done when

1. `node --test scripts/remote-desktop.test.mjs` passes, plus a test that starts the real helper, checks `info` and one key
   frame, sends `ack`, and sees it exit after stdin closes.
2. From a Mac and from an iPhone: the picture appears within 2 s, typing in Chinese and copy and paste work both ways,
   dragging a window is smooth on the local network, a second monitor can be chosen.
3. Closing the viewer while Shift is held leaves no key pressed.
4. Turning off **Allow remote control** on the Windows computer ends the session at once.
