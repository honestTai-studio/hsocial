//! Desktop capture through DXGI Desktop Duplication, plus the list of displays.

use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::{HMODULE, LUID, POINT, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

#[derive(Clone)]
pub struct Display {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub main: bool,
    pub rect: RECT,
    pub adapter: u32,
    pub output: u32,
    pub adapter_luid: u64,
}

fn luid_u64(luid: LUID) -> u64 {
    ((luid.HighPart as u32 as u64) << 32) | luid.LowPart as u64
}

fn utf16z(wide: &[u16]) -> String {
    let len = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
    String::from_utf16_lossy(&wide[..len])
}

/// `\\.\DISPLAY3` -> 3.
fn display_id(device_name: &str) -> Option<u32> {
    let digits: String = device_name.chars().skip_while(|c| !c.is_ascii_digit()).take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn monitor_name(device_name: &[u16; 32]) -> Option<String> {
    let mut device = DISPLAY_DEVICEW { cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
    let ok = unsafe { EnumDisplayDevicesW(PCWSTR(device_name.as_ptr()), 0, &mut device, 0) };
    if ok.as_bool() {
        let name = utf16z(&device.DeviceString);
        if !name.is_empty() {
            return Some(name);
        }
    }
    None
}

/// All displays attached to the desktop, main first. `id` is the number in `\\.\DISPLAYn`.
pub fn enumerate() -> Result<Vec<Display>, String> {
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.map_err(|e| format!("CreateDXGIFactory1: {e}"))?;
    let mut list: Vec<Display> = Vec::new();
    let mut ai = 0u32;
    loop {
        let adapter = match unsafe { factory.EnumAdapters1(ai) } {
            Ok(a) => a,
            Err(_) => break,
        };
        let adapter_index = ai;
        ai += 1;
        let (luid, software) = match unsafe { adapter.GetDesc1() } {
            Ok(d) => (luid_u64(d.AdapterLuid), (d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0),
            Err(_) => match unsafe { adapter.GetDesc() } {
                Ok(d) => (luid_u64(d.AdapterLuid), false),
                Err(_) => (0, false),
            },
        };
        if software {
            continue;
        }
        let mut oi = 0u32;
        loop {
            let output = match unsafe { adapter.EnumOutputs(oi) } {
                Ok(o) => o,
                Err(_) => break,
            };
            let output_index = oi;
            oi += 1;
            let Ok(desc) = (unsafe { output.GetDesc() }) else { continue };
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            let rect = desc.DesktopCoordinates;
            let width = (rect.right - rect.left).max(0) as u32;
            let height = (rect.bottom - rect.top).max(0) as u32;
            if width == 0 || height == 0 {
                continue;
            }
            let device_name = utf16z(&desc.DeviceName);
            let id = display_id(&device_name).filter(|id| !list.iter().any(|d| d.id == *id)).unwrap_or_else(|| {
                (1..).find(|id| !list.iter().any(|d| d.id == *id)).unwrap_or(1)
            });
            let name = monitor_name(&desc.DeviceName).unwrap_or_default();
            list.push(Display { id, name, width, height, main: false, rect, adapter: adapter_index, output: output_index, adapter_luid: luid });
        }
    }
    if let Some(main) = list.iter_mut().find(|d| d.rect.left == 0 && d.rect.top == 0) {
        main.main = true;
    } else if let Some(first) = list.first_mut() {
        first.main = true;
    }
    list.sort_by_key(|d| (!d.main, d.id));
    Ok(list)
}

/// Where the pointer is, as 0..1 within the display. May fall outside when the pointer is on another display.
pub fn cursor_relative(rect: RECT) -> (f64, f64) {
    let mut point = POINT::default();
    let width = (rect.right - rect.left) as f64;
    let height = (rect.bottom - rect.top) as f64;
    if width <= 0.0 || height <= 0.0 || unsafe { GetCursorPos(&mut point) }.is_err() {
        return (0.0, 0.0);
    }
    ((point.x - rect.left) as f64 / width, (point.y - rect.top) as f64 / height)
}

pub enum OpenError {
    AccessDenied(String),
    Failed(String),
}

pub struct Capture {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    /// 0, 1, 2, 3 = the upright picture is the captured surface turned 0, 90, 180, 270 degrees clockwise.
    pub rotation: u32,
    pub upright_width: u32,
    pub upright_height: u32,
}

pub enum Acquired {
    Timeout,
    Frame { texture: Option<ID3D11Texture2D>, presented: bool },
    Lost(String),
    Failed(String),
}

impl Capture {
    pub fn open(display: &Display) -> Result<Capture, OpenError> {
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.map_err(|e| OpenError::Failed(format!("CreateDXGIFactory1: {e}")))?;
        let adapter = unsafe { factory.EnumAdapters1(display.adapter) }.map_err(|e| OpenError::Failed(format!("EnumAdapters1: {e}")))?;
        let output = unsafe { adapter.EnumOutputs(display.output) }.map_err(|e| OpenError::Failed(format!("EnumOutputs: {e}")))?;
        let output1: IDXGIOutput1 = Interface::cast(&output).map_err(|e| OpenError::Failed(format!("IDXGIOutput1: {e}")))?;
        let desc = unsafe { output.GetDesc() }.map_err(|e| OpenError::Failed(format!("output desc: {e}")))?;

        let flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
        let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        let mut level = D3D_FEATURE_LEVEL::default();
        unsafe {
            D3D11CreateDevice(&adapter, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), flags, Some(&levels), D3D11_SDK_VERSION, Some(&mut device), Some(&mut level), Some(&mut context))
        }
        .map_err(|e| OpenError::Failed(format!("D3D11CreateDevice: {e}")))?;
        let device = device.ok_or_else(|| OpenError::Failed("no D3D11 device".into()))?;
        let context = context.ok_or_else(|| OpenError::Failed("no D3D11 context".into()))?;
        if let Ok(multithread) = Interface::cast::<ID3D11Multithread>(&device) {
            let _ = unsafe { multithread.SetMultithreadProtected(true) };
        }

        let duplication = match unsafe { output1.DuplicateOutput(&device) } {
            Ok(d) => d,
            Err(e) => {
                let message = format!("DuplicateOutput: {e}");
                return Err(if e.code() == windows::Win32::Foundation::E_ACCESSDENIED || e.code() == DXGI_ERROR_NOT_CURRENTLY_AVAILABLE {
                    OpenError::AccessDenied(message)
                } else {
                    OpenError::Failed(message)
                });
            }
        };
        let dupl = unsafe { duplication.GetDesc() };
        let rotation = match dupl.Rotation {
            DXGI_MODE_ROTATION_ROTATE90 => 1,
            DXGI_MODE_ROTATION_ROTATE180 => 2,
            DXGI_MODE_ROTATION_ROTATE270 => 3,
            _ => 0,
        };
        let rect = desc.DesktopCoordinates;
        let upright_width = (rect.right - rect.left).max(0) as u32;
        let upright_height = (rect.bottom - rect.top).max(0) as u32;
        Ok(Capture {
            device,
            context,
            duplication,
            rotation,
            upright_width,
            upright_height,
        })
    }

    pub fn acquire(&self, timeout_ms: u32) -> Acquired {
        let mut info: DXGI_OUTDUPL_FRAME_INFO = unsafe { std::mem::zeroed() };
        let mut resource: Option<IDXGIResource> = None;
        match unsafe { self.duplication.AcquireNextFrame(timeout_ms, &mut info, &mut resource) } {
            Ok(()) => {
                let presented = info.LastPresentTime != 0;
                let texture = resource.and_then(|r| Interface::cast::<ID3D11Texture2D>(&r).ok());
                Acquired::Frame { texture, presented }
            }
            Err(e) => {
                let code = e.code();
                if code == DXGI_ERROR_WAIT_TIMEOUT {
                    Acquired::Timeout
                } else if code == DXGI_ERROR_ACCESS_LOST
                    || code == DXGI_ERROR_SESSION_DISCONNECTED
                    || code == DXGI_ERROR_DEVICE_REMOVED
                    || code == DXGI_ERROR_DEVICE_RESET
                    || code == windows::Win32::Foundation::E_ACCESSDENIED
                {
                    Acquired::Lost(format!("{e}"))
                } else {
                    Acquired::Failed(format!("AcquireNextFrame: {e}"))
                }
            }
        }
    }

    pub fn release(&self) {
        unsafe {
            let _ = self.duplication.ReleaseFrame();
        }
    }
}
