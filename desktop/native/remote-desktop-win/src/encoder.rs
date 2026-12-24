//! H.264 encoding through Media Foundation: a hardware transform on the capture adapter when there
//! is one, otherwise the inbox software encoder. Both take NV12 and deliver Annex B, which the
//! packager turns into AVCC with an avcC record.

use crate::convert::Nv12Frame;
use crate::h264::{self, Packager};
use std::mem::ManuallyDrop;
use windows::core::{GUID, Interface};
use windows::Win32::Foundation::VARIANT_BOOL;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Variant::{VARIANT, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4};

pub struct Encoded {
    pub seq: u32,
    pub key: bool,
    pub avcc: Vec<u8>,
    pub data: Vec<u8>,
    /// The encoder took this picture but there is nothing to send. `key` then means it was broken
    /// (a key frame without parameter sets), so the next picture should be a key frame.
    pub dropped: bool,
}

pub struct EncoderParams {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
    pub adapter_luid: u64,
}

pub struct Encoder {
    backend: Backend,
    packager: Packager,
    pub name: String,
}

enum Backend {
    Async(AsyncMft),
    Sync(SyncMft),
}

struct AsyncMft {
    mft: Mft,
    events: IMFMediaEventGenerator,
    credits: u32,
    _manager: Option<IMFDXGIDeviceManager>,
}

struct SyncMft {
    mft: Mft,
}

struct Mft {
    transform: IMFTransform,
    codec: Option<ICodecAPI>,
    provides_samples: bool,
    out_size: u32,
    output_sample: Option<IMFSample>,
    d3d: bool,
    staging: Option<Staging>,
}

struct Staging {
    texture: ID3D11Texture2D,
    width: u32,
    height: u32,
    cpu: Vec<u8>,
}

// MARK: - Media type helpers

fn make_video_type() -> Result<IMFMediaType, String> {
    let t = unsafe { MFCreateMediaType() }.map_err(|e| format!("MFCreateMediaType: {e}"))?;
    unsafe { t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video) }.map_err(|e| format!("major type: {e}"))?;
    Ok(t)
}

fn frame_size(width: u32, height: u32) -> u64 {
    ((width as u64) << 32) | height as u64
}

fn frame_rate(fps: u32) -> u64 {
    ((fps.max(1) as u64) << 32) | 1
}

fn make_nv12_type(p: &EncoderParams, full: bool) -> Result<IMFMediaType, String> {
    let t = make_video_type()?;
    unsafe {
        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(|e| format!("nv12 subtype: {e}"))?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| format!("interlace: {e}"))?;
        t.SetUINT64(&MF_MT_FRAME_SIZE, frame_size(p.width, p.height)).map_err(|e| format!("frame size: {e}"))?;
        t.SetUINT64(&MF_MT_FRAME_RATE, frame_rate(p.fps)).map_err(|e| format!("frame rate: {e}"))?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1).map_err(|e| format!("aspect: {e}"))?;
        if full {
            // What the shader actually writes: BT.709 limited range, top-down, packed rows.
            let _ = t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
            let _ = t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
            let _ = t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
            let _ = t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
            let _ = t.SetUINT32(&MF_MT_DEFAULT_STRIDE, p.width);
        }
    }
    Ok(t)
}

fn make_h264_type(p: &EncoderParams, attempt: u32) -> Result<IMFMediaType, String> {
    let t = make_video_type()?;
    unsafe {
        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(|e| format!("h264 subtype: {e}"))?;
        t.SetUINT32(&MF_MT_AVG_BITRATE, p.bitrate).map_err(|e| format!("bitrate: {e}"))?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| format!("interlace: {e}"))?;
        t.SetUINT64(&MF_MT_FRAME_SIZE, frame_size(p.width, p.height)).map_err(|e| format!("frame size: {e}"))?;
        t.SetUINT64(&MF_MT_FRAME_RATE, frame_rate(p.fps)).map_err(|e| format!("frame rate: {e}"))?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1).map_err(|e| format!("aspect: {e}"))?;
        if attempt <= 1 {
            let _ = t.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);
        }
        if attempt == 0 {
            let _ = t.SetUINT32(&MF_MT_MAX_KEYFRAME_SPACING, 36_000);
        }
    }
    Ok(t)
}

fn set_output_type(transform: &IMFTransform, p: &EncoderParams) -> Result<(), String> {
    let mut last = String::new();
    for attempt in 0..3 {
        let t = make_h264_type(p, attempt)?;
        match unsafe { transform.SetOutputType(0, &t, 0) } {
            Ok(()) => return Ok(()),
            Err(e) => last = format!("SetOutputType({attempt}): {e}"),
        }
    }
    Err(last)
}

fn set_input_type(transform: &IMFTransform, p: &EncoderParams) -> Result<(), String> {
    let mut last = String::new();
    for attempt in 0..3 {
        let t = make_nv12_type(p, attempt == 0)?;
        match unsafe { transform.SetInputType(0, &t, 0) } {
            Ok(()) => return Ok(()),
            Err(e) => last = format!("SetInputType({attempt}): {e}"),
        }
    }
    Err(last)
}

fn set_types(transform: &IMFTransform, p: &EncoderParams) -> Result<(), String> {
    let first = set_output_type(transform, p).and_then(|_| set_input_type(transform, p));
    if first.is_ok() {
        return Ok(());
    }
    // Some transforms want the input first: clear both and try the other way round.
    unsafe {
        let _ = transform.SetInputType(0, None::<&IMFMediaType>, 0);
        let _ = transform.SetOutputType(0, None::<&IMFMediaType>, 0);
    }
    let second = set_input_type(transform, p).and_then(|_| set_output_type(transform, p));
    match (first, second) {
        (Ok(()), _) | (_, Ok(())) => Ok(()),
        (Err(a), Err(b)) => Err(format!("{a}; {b}")),
    }
}

// MARK: - Codec API

fn variant_u32(value: u32) -> VARIANT {
    let mut v = VARIANT::default();
    v.Anonymous.Anonymous = ManuallyDrop::new(VARIANT_0_0 {
        vt: VT_UI4,
        wReserved1: 0,
        wReserved2: 0,
        wReserved3: 0,
        Anonymous: VARIANT_0_0_0 { ulVal: value },
    });
    v
}

fn variant_bool(value: bool) -> VARIANT {
    let mut v = VARIANT::default();
    v.Anonymous.Anonymous = ManuallyDrop::new(VARIANT_0_0 {
        vt: VT_BOOL,
        wReserved1: 0,
        wReserved2: 0,
        wReserved3: 0,
        Anonymous: VARIANT_0_0_0 { boolVal: VARIANT_BOOL(if value { -1 } else { 0 }) },
    });
    v
}

fn set_u32(api: &ICodecAPI, guid: &GUID, value: u32) -> Result<(), windows::core::Error> {
    unsafe { api.SetValue(guid, &variant_u32(value)) }
}

fn set_bool(api: &ICodecAPI, guid: &GUID, value: bool) -> Result<(), windows::core::Error> {
    unsafe { api.SetValue(guid, &variant_bool(value)) }
}

fn configure_codec(api: &ICodecAPI, bitrate: u32) {
    let has = |guid: &GUID| unsafe { api.IsSupported(guid) }.is_ok();
    if has(&CODECAPI_AVEncCommonRateControlMode) {
        for mode in [eAVEncCommonRateControlMode_CBR.0 as u32, eAVEncCommonRateControlMode_LowDelayVBR.0 as u32] {
            if set_u32(api, &CODECAPI_AVEncCommonRateControlMode, mode).is_ok() {
                break;
            }
        }
    }
    let _ = set_u32(api, &CODECAPI_AVEncCommonMeanBitRate, bitrate);
    let _ = set_u32(api, &CODECAPI_AVEncCommonMaxBitRate, bitrate);
    if has(&CODECAPI_AVLowLatencyMode) {
        let _ = set_bool(api, &CODECAPI_AVLowLatencyMode, true);
    }
    if has(&CODECAPI_AVEncCommonRealTime) {
        let _ = set_bool(api, &CODECAPI_AVEncCommonRealTime, true);
    }
    // No B-frames, no look-ahead, and a key frame interval that is effectively "never".
    if has(&CODECAPI_AVEncMPVDefaultBPictureCount) {
        let _ = set_u32(api, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    }
    if has(&CODECAPI_AVEncMPVGOPSize) {
        let _ = set_u32(api, &CODECAPI_AVEncMPVGOPSize, 36_000);
    }
    if has(&CODECAPI_AVEncVideoMaxKeyframeDistance) {
        let _ = set_u32(api, &CODECAPI_AVEncVideoMaxKeyframeDistance, 36_000);
    }
    if has(&CODECAPI_AVEncH264CABACEnable) {
        let _ = set_bool(api, &CODECAPI_AVEncH264CABACEnable, true);
    }
    if has(&CODECAPI_AVEncMPVSceneDetection) {
        let _ = set_u32(api, &CODECAPI_AVEncMPVSceneDetection, eAVEncMPVSceneDetection_None.0 as u32);
    }
}

// MARK: - Transform enumeration

fn friendly_name(activate: &IMFActivate) -> String {
    let mut buf = [0u16; 256];
    match unsafe { activate.GetString(&MFT_FRIENDLY_NAME_Attribute, &mut buf, None) } {
        Ok(()) => {
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16_lossy(&buf[..len])
        }
        Err(_) => String::new(),
    }
}

fn enum_encoders(flags: MFT_ENUM_FLAG) -> Result<Vec<IMFActivate>, String> {
    let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
    let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
    let mut ptr: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count: u32 = 0;
    unsafe { MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, Some(&input), Some(&output), &mut ptr, &mut count) }
        .map_err(|e| format!("MFTEnumEx: {e}"))?;
    let mut list = Vec::new();
    if !ptr.is_null() {
        unsafe {
            for i in 0..count as usize {
                if let Some(a) = (*ptr.add(i)).clone() {
                    list.push(a);
                }
            }
            CoTaskMemFree(Some(ptr as *const core::ffi::c_void));
        }
    }
    Ok(list)
}

// MARK: - The transform wrapper

impl Mft {
    fn open(activate: &IMFActivate, p: &EncoderParams, manager: Option<&IMFDXGIDeviceManager>, device: Option<&ID3D11Device>) -> Result<(Mft, Option<IMFMediaEventGenerator>, bool, Packager), String> {
        let is_async = unsafe { activate.GetUINT32(&MF_TRANSFORM_ASYNC) }.unwrap_or(0) != 0;
        if is_async {
            unsafe { activate.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) }.map_err(|e| format!("unlock async: {e}"))?;
        }
        let transform: IMFTransform = unsafe { activate.ActivateObject() }.map_err(|e| format!("ActivateObject: {e}"))?;
        if let Ok(attrs) = unsafe { transform.GetAttributes() } {
            // The unlock must be set on the transform itself before any other call on an asynchronous encoder.
            if is_async {
                unsafe { attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) }.map_err(|e| format!("unlock async transform: {e}"))?;
            }
            let _ = unsafe { attrs.SetUINT32(&MF_LOW_LATENCY, 1) };
        }
        let d3d = manager.is_some();
        if let Some(manager) = manager {
            unsafe { transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, Interface::as_raw(manager) as usize) }.map_err(|e| format!("SET_D3D_MANAGER: {e}"))?;
        }
        set_types(&transform, p)?;

        // Some encoders describe their parameter sets in the output type instead of the stream.
        let mut packager = Packager::new();
        if let Ok(output_type) = unsafe { transform.GetOutputCurrentType(0) } {
            read_sequence_header(&output_type, &mut packager);
        }

        let codec: Option<ICodecAPI> = Interface::cast::<ICodecAPI>(&transform).ok();
        if let Some(api) = &codec {
            configure_codec(api, p.bitrate);
        }

        unsafe {
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0).map_err(|e| format!("BEGIN_STREAMING: {e}"))?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0).map_err(|e| format!("START_OF_STREAM: {e}"))?;
        }
        let info = unsafe { transform.GetOutputStreamInfo(0) }.map_err(|e| format!("GetOutputStreamInfo: {e}"))?;
        let provides_samples = (info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;
        let out_size = info.cbSize.max(p.width * p.height * 3 / 2 + 65_536);

        let staging = if d3d {
            None
        } else {
            let texture = create_staging(device.ok_or("no device for staging")?, p.width, p.height)?;
            Some(Staging { texture, width: p.width, height: p.height, cpu: vec![0u8; (p.width * p.height * 3 / 2) as usize] })
        };
        let mft = Mft { transform, codec, provides_samples, out_size, output_sample: None, d3d, staging };
        // Synchronous encoders have no event generator; their output comes straight from ProcessOutput.
        let events: Option<IMFMediaEventGenerator> = if is_async {
            Some(Interface::cast(&mft.transform).map_err(|e| format!("event generator: {e}"))?)
        } else {
            None
        };
        Ok((mft, events, is_async, packager))
    }

    fn ensure_output_sample(&mut self) -> Result<IMFSample, String> {
        if let Some(s) = self.output_sample.take() {
            return Ok(s);
        }
        let buffer = unsafe { MFCreateMemoryBuffer(self.out_size) }.map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
        let sample = unsafe { MFCreateSample() }.map_err(|e| format!("MFCreateSample: {e}"))?;
        unsafe { sample.AddBuffer(&buffer) }.map_err(|e| format!("AddBuffer: {e}"))?;
        Ok(sample)
    }

    fn make_sample(&mut self, frame: &Nv12Frame, seq: u32, context: &ID3D11DeviceContext) -> Result<IMFSample, String> {
        let sample = unsafe { MFCreateSample() }.map_err(|e| format!("MFCreateSample: {e}"))?;
        if self.d3d {
            let buffer = unsafe { MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &frame.texture, 0, false) }.map_err(|e| format!("MFCreateDXGISurfaceBuffer: {e}"))?;
            unsafe { sample.AddBuffer(&buffer) }.map_err(|e| format!("AddBuffer: {e}"))?;
        } else {
            let staging = self.staging.as_mut().ok_or("no staging texture")?;
            staging.copy_from(context, &frame.texture)?;
            let len = staging.cpu.len() as u32;
            let buffer = unsafe { MFCreateMemoryBuffer(len) }.map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            unsafe { buffer.Lock(&mut ptr, None, None) }.map_err(|e| format!("Lock: {e}"))?;
            if !ptr.is_null() {
                unsafe { std::ptr::copy_nonoverlapping(staging.cpu.as_ptr(), ptr, len as usize) };
            }
            unsafe { buffer.Unlock() }.map_err(|e| format!("Unlock: {e}"))?;
            unsafe { buffer.SetCurrentLength(len) }.map_err(|e| format!("SetCurrentLength: {e}"))?;
            unsafe { sample.AddBuffer(&buffer) }.map_err(|e| format!("AddBuffer: {e}"))?;
        }
        unsafe { sample.SetSampleTime(seq as i64) }.map_err(|e| format!("SetSampleTime: {e}"))?;
        unsafe { sample.SetSampleDuration(1) }.map_err(|e| format!("SetSampleDuration: {e}"))?;
        Ok(sample)
    }

    fn renegotiate_output(&mut self, packager: &mut Packager) -> Result<(), String> {
        let mut last = String::from("no output type");
        for i in 0..8 {
            match unsafe { self.transform.GetOutputAvailableType(0, i) } {
                Ok(t) => {
                    if unsafe { self.transform.SetOutputType(0, &t, 0) }.is_ok() {
                        read_sequence_header(&t, packager);
                        return Ok(());
                    }
                    last = format!("SetOutputType({i}) rejected");
                }
                Err(e) => {
                    last = format!("GetOutputAvailableType({i}): {e}");
                    break;
                }
            }
        }
        Err(last)
    }

    /// One output, if the transform has one ready.
    fn process_one(&mut self, packager: &mut Packager) -> Result<Option<Encoded>, String> {
        for _ in 0..4 {
            let sample = if self.provides_samples { None } else { Some(self.ensure_output_sample()?) };
            let mut buffer = MFT_OUTPUT_DATA_BUFFER { dwStreamID: 0, pSample: ManuallyDrop::new(sample), dwStatus: 0, pEvents: ManuallyDrop::new(None) };
            let mut status = 0u32;
            let result = unsafe { self.transform.ProcessOutput(0, std::slice::from_mut(&mut buffer), &mut status) };
            let sample = ManuallyDrop::into_inner(buffer.pSample);
            drop(ManuallyDrop::into_inner(buffer.pEvents));
            match result {
                Ok(()) => {
                    let Some(sample) = sample else { return Ok(None) };
                    let encoded = extract(&sample, packager)?;
                    if !self.provides_samples {
                        self.output_sample = Some(sample);
                    }
                    return Ok(Some(encoded));
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => {
                    if !self.provides_samples {
                        self.output_sample = sample;
                    }
                    return Ok(None);
                }
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    if !self.provides_samples {
                        self.output_sample = sample;
                    }
                    self.renegotiate_output(packager)?;
                }
                Err(e) => {
                    if !self.provides_samples {
                        self.output_sample = sample;
                    }
                    return Err(format!("ProcessOutput: {e}"));
                }
            }
        }
        Err("output type kept changing".into())
    }

    /// Reads outputs until the transform wants more input (synchronous transforms).
    fn drain(&mut self, packager: &mut Packager, out: &mut Vec<Encoded>) -> Result<(), String> {
        loop {
            match self.process_one(packager)? {
                Some(encoded) => out.push(encoded),
                None => return Ok(()),
            }
        }
    }
}

fn read_sequence_header(t: &IMFMediaType, packager: &mut Packager) {
    if let Ok(size) = unsafe { t.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) } {
        if size > 0 && size <= 8192 {
            let mut buf = vec![0u8; size as usize];
            if unsafe { t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut buf, None) }.is_ok() {
                packager.set_sequence_header(&buf);
            }
        }
    }
}

fn extract(sample: &IMFSample, packager: &mut Packager) -> Result<Encoded, String> {
    let seq = unsafe { sample.GetSampleTime() }.map_err(|e| format!("GetSampleTime: {e}"))?;
    if seq <= 0 {
        return Ok(Encoded { seq: 0, key: false, avcc: Vec::new(), data: Vec::new(), dropped: true });
    }
    let seq = seq as u32;
    let buffer = unsafe { sample.ConvertToContiguousBuffer() }.map_err(|e| format!("ConvertToContiguousBuffer: {e}"))?;
    let len = unsafe { buffer.GetCurrentLength() }.map_err(|e| format!("GetCurrentLength: {e}"))? as usize;
    let mut ptr: *mut u8 = std::ptr::null_mut();
    unsafe { buffer.Lock(&mut ptr, None, None) }.map_err(|e| format!("Lock: {e}"))?;
    let data = if ptr.is_null() || len == 0 { Vec::new() } else { unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec() };
    let _ = unsafe { buffer.Unlock() };
    match packager.push(&data) {
        Some(p) => Ok(Encoded { seq, key: p.key, avcc: p.avcc, data: p.data, dropped: false }),
        None => {
            // A key frame we could not describe (no SPS/PPS) is broken; anything else is just nothing to send.
            let key = h264::has_idr(&h264::split_annexb(&data));
            Ok(Encoded { seq, key, avcc: Vec::new(), data: Vec::new(), dropped: true })
        }
    }
}

fn create_staging(device: &ID3D11Device, width: u32, height: u32) -> Result<ID3D11Texture2D, String> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_NV12,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut texture: Option<ID3D11Texture2D> = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }.map_err(|e| format!("CreateTexture2D staging: {e}"))?;
    texture.ok_or_else(|| "CreateTexture2D staging returned nothing".into())
}

impl Staging {
    /// Copies the GPU NV12 picture into `cpu` as tightly packed NV12 (stride = width).
    fn copy_from(&mut self, context: &ID3D11DeviceContext, texture: &ID3D11Texture2D) -> Result<(), String> {
        unsafe { context.CopyResource(&self.texture, texture) };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { context.Map(&self.texture, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }.map_err(|e| format!("Map staging: {e}"))?;
        let result = (|| -> Result<(), String> {
            let base = mapped.pData as *const u8;
            if base.is_null() {
                return Err("staging map returned no pointer".into());
            }
            let w = self.width as usize;
            let h = self.height as usize;
            let pitch = mapped.RowPitch as usize;
            if pitch < w {
                return Err(format!("staging pitch {pitch} is smaller than width {w}"));
            }
            for y in 0..h {
                unsafe { std::ptr::copy_nonoverlapping(base.add(y * pitch), self.cpu.as_mut_ptr().add(y * w), w) };
            }
            // NV12: the interleaved UV plane follows the luma plane at RowPitch * height.
            let chroma = unsafe { base.add(pitch * h) };
            let chroma_rows = h / 2;
            let offset = w * h;
            for y in 0..chroma_rows {
                unsafe { std::ptr::copy_nonoverlapping(chroma.add(y * pitch), self.cpu.as_mut_ptr().add(offset + y * w), w) };
            }
            Ok(())
        })();
        unsafe { context.Unmap(&self.texture, 0) };
        result
    }
}

// MARK: - Encoder

impl Encoder {
    pub fn new(device: &ID3D11Device, context: &ID3D11DeviceContext, p: &EncoderParams, allow_hardware: bool) -> Result<Encoder, String> {
        if allow_hardware {
            match Self::new_hardware(device, context, p) {
                Ok(enc) => {
                    eprintln!("[remote-desktop] encoder: hardware, {}", enc.name);
                    return Ok(enc);
                }
                Err(e) => eprintln!("[remote-desktop] hardware encoder unavailable: {e}"),
            }
        }
        match Self::new_software(device, context, p) {
            Ok(enc) => {
                eprintln!("[remote-desktop] encoder: software, {}", enc.name);
                Ok(enc)
            }
            Err(e) => Err(format!("no usable H.264 encoder: {e}")),
        }
    }

    fn new_hardware(device: &ID3D11Device, _context: &ID3D11DeviceContext, p: &EncoderParams) -> Result<Encoder, String> {
        let mut manager: Option<IMFDXGIDeviceManager> = None;
        let mut token = 0u32;
        unsafe { MFCreateDXGIDeviceManager(&mut token, &mut manager) }.map_err(|e| format!("MFCreateDXGIDeviceManager: {e}"))?;
        let manager = manager.ok_or("no device manager")?;
        unsafe { manager.ResetDevice(device, token) }.map_err(|e| format!("ResetDevice: {e}"))?;

        let activates = enum_encoders(MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER)?;
        if activates.is_empty() {
            return Err("no hardware encoder registered".into());
        }
        // Encoders on the adapter that owns the display come first; those that do not report an
        // adapter are tried after them; encoders on another adapter are skipped.
        let mut ordered: Vec<&IMFActivate> = Vec::new();
        let mut unknown: Vec<&IMFActivate> = Vec::new();
        for a in &activates {
            match unsafe { a.GetUINT64(&MFT_ENUM_ADAPTER_LUID) } {
                Ok(luid) if luid == p.adapter_luid => ordered.push(a),
                Ok(_) => {}
                Err(_) => unknown.push(a),
            }
        }
        ordered.extend(unknown);
        if ordered.is_empty() {
            return Err("no hardware encoder on the display adapter".into());
        }
        let mut errors = Vec::new();
        for a in ordered {
            let name = friendly_name(a);
            match Mft::open(a, p, Some(&manager), Some(device)) {
                Ok((mft, events, is_async, packager)) => {
                    let encoder = if is_async {
                        let Some(events) = events else {
                            errors.push(format!("{name}: async encoder without event generator"));
                            continue;
                        };
                        Encoder { backend: Backend::Async(AsyncMft { mft, events, credits: 0, _manager: Some(manager) }), packager, name }
                    } else {
                        Encoder { backend: Backend::Sync(SyncMft { mft }), packager, name }
                    };
                    return Ok(encoder);
                }
                Err(e) => errors.push(format!("{name}: {e}")),
            }
        }
        Err(errors.join("; "))
    }

    fn new_software(device: &ID3D11Device, _context: &ID3D11DeviceContext, p: &EncoderParams) -> Result<Encoder, String> {
        let activates = enum_encoders(MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER)?;
        if activates.is_empty() {
            return Err("no software encoder registered".into());
        }
        // The inbox encoder is the safe choice; prefer it by name when several are listed.
        let mut ordered: Vec<&IMFActivate> = activates.iter().collect();
        ordered.sort_by_key(|a| !friendly_name(a).to_ascii_lowercase().contains("h264 encoder mft"));
        let mut errors = Vec::new();
        for a in ordered {
            let name = friendly_name(a);
            match Mft::open(a, p, None, Some(device)) {
                Ok((mft, events, is_async, packager)) => {
                    let encoder = if is_async {
                        let Some(events) = events else {
                            errors.push(format!("{name}: async encoder without event generator"));
                            continue;
                        };
                        Encoder { backend: Backend::Async(AsyncMft { mft, events, credits: 0, _manager: None }), packager, name }
                    } else {
                        Encoder { backend: Backend::Sync(SyncMft { mft }), packager, name }
                    };
                    return Ok(encoder);
                }
                Err(e) => errors.push(format!("{name}: {e}")),
            }
        }
        Err(errors.join("; "))
    }

    pub fn ready(&self) -> bool {
        match &self.backend {
            Backend::Async(a) => a.credits > 0,
            Backend::Sync(_) => true,
        }
    }

    pub fn set_bitrate(&mut self, bitrate: u32) {
        if let Some(api) = self.mft().codec.as_ref() {
            let _ = set_u32(api, &CODECAPI_AVEncCommonMeanBitRate, bitrate);
            let _ = set_u32(api, &CODECAPI_AVEncCommonMaxBitRate, bitrate);
        }
    }

    fn mft(&self) -> &Mft {
        match &self.backend {
            Backend::Async(a) => &a.mft,
            Backend::Sync(s) => &s.mft,
        }
    }

    /// Feeds one picture. Returns whatever the encoder produced right away (synchronous transforms).
    pub fn submit(&mut self, frame: &Nv12Frame, seq: u32, force_key: bool, context: &ID3D11DeviceContext) -> Result<Vec<Encoded>, String> {
        let packager = &mut self.packager;
        match &mut self.backend {
            Backend::Async(a) => {
                if force_key {
                    if let Some(api) = a.mft.codec.as_ref() {
                        let _ = set_u32(api, &CODECAPI_AVEncVideoForceKeyFrame, 1);
                    }
                }
                if a.credits == 0 {
                    return Err("encoder has no input credit".into());
                }
                let sample = a.mft.make_sample(frame, seq, context)?;
                match unsafe { a.mft.transform.ProcessInput(0, &sample, 0) } {
                    Ok(()) => {
                        a.credits -= 1;
                        Ok(Vec::new())
                    }
                    Err(e) => Err(format!("ProcessInput: {e}")),
                }
            }
            Backend::Sync(s) => {
                if force_key {
                    if let Some(api) = s.mft.codec.as_ref() {
                        let _ = set_u32(api, &CODECAPI_AVEncVideoForceKeyFrame, 1);
                    }
                }
                let sample = s.mft.make_sample(frame, seq, context)?;
                let mut out = Vec::new();
                let mut attempts = 0;
                loop {
                    match unsafe { s.mft.transform.ProcessInput(0, &sample, 0) } {
                        Ok(()) => break,
                        Err(e) if e.code() == MF_E_NOTACCEPTING && attempts < 8 => {
                            attempts += 1;
                            s.mft.drain(packager, &mut out)?;
                        }
                        Err(e) => return Err(format!("ProcessInput: {e}")),
                    }
                }
                s.mft.drain(packager, &mut out)?;
                Ok(out)
            }
        }
    }

    /// Collects pictures produced by an asynchronous transform. Never blocks.
    pub fn poll(&mut self) -> Result<Vec<Encoded>, String> {
        let Backend::Async(a) = &mut self.backend else { return Ok(Vec::new()) };
        let packager = &mut self.packager;
        let mut out = Vec::new();
        loop {
            match unsafe { a.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(event) => {
                    let kind = unsafe { event.GetType() }.map_err(|e| format!("event type: {e}"))?;
                    if let Ok(status) = unsafe { event.GetStatus() } {
                        if status.is_err() {
                            return Err(format!("encoder reported failure {status:?}"));
                        }
                    }
                    if kind == METransformNeedInput.0 as u32 {
                        a.credits += 1;
                    } else if kind == METransformHaveOutput.0 as u32 {
                        match a.mft.process_one(packager)? {
                            Some(encoded) => out.push(encoded),
                            None => {}
                        }
                    } else if kind == MEError.0 as u32 {
                        return Err("encoder error event".into());
                    }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => break,
                Err(e) => return Err(format!("GetEvent: {e}")),
            }
        }
        Ok(out)
    }
}
