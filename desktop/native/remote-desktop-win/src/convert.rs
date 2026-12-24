// Turns a captured desktop texture into NV12 on the GPU with the embedded shaders from build.rs.

use windows::core::Interface;
use windows::Win32::Graphics::Direct3D::D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;

const BLOBS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/convert.cso"));

#[repr(C)]
#[derive(Clone, Copy)]
struct Params {
    src: [f32; 2],
    dst: [f32; 2],
    rotation: u32,
    hdr: u32,
    sdr_white: f32,
    pad: u32,
}

/// One NV12 texture with its two plane views, ready to be rendered into and handed to the encoder.
#[derive(Clone)]
pub struct Nv12Frame {
    pub texture: ID3D11Texture2D,
    luma: ID3D11RenderTargetView,
    chroma: ID3D11RenderTargetView,
    pub width: u32,
    pub height: u32,
}

impl Nv12Frame {
    /// Identity of the texture, for pool bookkeeping.
    pub fn raw(&self) -> *mut core::ffi::c_void {
        self.texture.as_raw()
    }
}

pub fn create_nv12_frame(device: &ID3D11Device, width: u32, height: u32) -> Result<Nv12Frame, String> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_NV12,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };
    let mut texture: Option<ID3D11Texture2D> = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }.map_err(|e| format!("CreateTexture2D NV12 {width}x{height}: {e}"))?;
    let texture = texture.ok_or("CreateTexture2D returned nothing")?;

    let luma_desc = D3D11_RENDER_TARGET_VIEW_DESC {
        Format: DXGI_FORMAT_R8_UNORM,
        ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
        Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 } },
    };
    let chroma_desc = D3D11_RENDER_TARGET_VIEW_DESC {
        Format: DXGI_FORMAT_R8G8_UNORM,
        ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
        Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 } },
    };
    let mut luma: Option<ID3D11RenderTargetView> = None;
    let mut chroma: Option<ID3D11RenderTargetView> = None;
    unsafe { device.CreateRenderTargetView(&texture, Some(&luma_desc), Some(&mut luma)) }.map_err(|e| format!("luma view: {e}"))?;
    unsafe { device.CreateRenderTargetView(&texture, Some(&chroma_desc), Some(&mut chroma)) }.map_err(|e| format!("chroma view: {e}"))?;
    Ok(Nv12Frame {
        texture,
        luma: luma.ok_or("no luma view")?,
        chroma: chroma.ok_or("no chroma view")?,
        width,
        height,
    })
}

pub struct Converter {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    vs: ID3D11VertexShader,
    luma: ID3D11PixelShader,
    chroma: ID3D11PixelShader,
    sampler: ID3D11SamplerState,
    params: ID3D11Buffer,
}

fn shader_blobs() -> Result<[&'static [u8]; 3], String> {
    let mut out: [&'static [u8]; 3] = [&[]; 3];
    let mut at = 0usize;
    for slot in out.iter_mut() {
        if at + 4 > BLOBS.len() { return Err("shader blob is truncated".into()); }
        let len = u32::from_le_bytes([BLOBS[at], BLOBS[at + 1], BLOBS[at + 2], BLOBS[at + 3]]) as usize;
        at += 4;
        if at + len > BLOBS.len() { return Err("shader blob is truncated".into()); }
        *slot = &BLOBS[at..at + len];
        at += len;
    }
    Ok(out)
}

impl Converter {
    pub fn new(device: &ID3D11Device, context: &ID3D11DeviceContext) -> Result<Self, String> {
        let [vs_blob, luma_blob, chroma_blob] = shader_blobs()?;
        let mut vs: Option<ID3D11VertexShader> = None;
        let mut luma: Option<ID3D11PixelShader> = None;
        let mut chroma: Option<ID3D11PixelShader> = None;
        unsafe {
            device.CreateVertexShader(vs_blob, None, Some(&mut vs)).map_err(|e| format!("vertex shader: {e}"))?;
            device.CreatePixelShader(luma_blob, None, Some(&mut luma)).map_err(|e| format!("luma shader: {e}"))?;
            device.CreatePixelShader(chroma_blob, None, Some(&mut chroma)).map_err(|e| format!("chroma shader: {e}"))?;
        }
        let sampler_desc = D3D11_SAMPLER_DESC {
            Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
            AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
            MipLODBias: 0.0,
            MaxAnisotropy: 1,
            ComparisonFunc: D3D11_COMPARISON_ALWAYS,
            BorderColor: [0.0; 4],
            MinLOD: 0.0,
            MaxLOD: f32::MAX,
        };
        let mut sampler: Option<ID3D11SamplerState> = None;
        unsafe { device.CreateSamplerState(&sampler_desc, Some(&mut sampler)) }.map_err(|e| format!("sampler: {e}"))?;
        let buffer_desc = D3D11_BUFFER_DESC {
            ByteWidth: std::mem::size_of::<Params>() as u32,
            Usage: D3D11_USAGE_DYNAMIC,
            BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
            CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
            MiscFlags: 0,
            StructureByteStride: 0,
        };
        let mut params: Option<ID3D11Buffer> = None;
        unsafe { device.CreateBuffer(&buffer_desc, None, Some(&mut params)) }.map_err(|e| format!("params buffer: {e}"))?;
        let converter = Converter {
            device: device.clone(),
            context: context.clone(),
            vs: vs.ok_or("no vertex shader")?,
            luma: luma.ok_or("no luma shader")?,
            chroma: chroma.ok_or("no chroma shader")?,
            sampler: sampler.ok_or("no sampler")?,
            params: params.ok_or("no params buffer")?,
        };
        unsafe {
            context.IASetInputLayout(None);
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&converter.vs, None);
            context.PSSetSamplers(0, Some(&[Some(converter.sampler.clone())]));
            context.VSSetConstantBuffers(0, Some(&[Some(converter.params.clone())]));
            context.PSSetConstantBuffers(0, Some(&[Some(converter.params.clone())]));
        }
        Ok(converter)
    }

    /// Renders `source` (BGRA8 or FP16) into the NV12 `target`. `rotation` is 0..3 quarter turns clockwise.
    pub fn convert(&self, source: &ID3D11Texture2D, target: &Nv12Frame, src_width: u32, src_height: u32, rotation: u32, hdr: u32) -> Result<(), String> {
        let mut srv: Option<ID3D11ShaderResourceView> = None;
        unsafe { self.device.CreateShaderResourceView(source, None, Some(&mut srv)) }.map_err(|e| format!("source view: {e}"))?;
        let srv = srv.ok_or("no source view")?;

        let params = Params {
            src: [src_width as f32, src_height as f32],
            dst: [target.width as f32, target.height as f32],
            rotation: rotation & 3,
            hdr,
            sdr_white: 80.0,
            pad: 0,
        };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { self.context.Map(&self.params, 0, D3D11_MAP_WRITE_DISCARD, 0, Some(&mut mapped)) }.map_err(|e| format!("map params: {e}"))?;
        unsafe {
            std::ptr::copy_nonoverlapping(&params as *const Params as *const u8, mapped.pData as *mut u8, std::mem::size_of::<Params>());
            self.context.Unmap(&self.params, 0);
        }

        let full = D3D11_VIEWPORT { TopLeftX: 0.0, TopLeftY: 0.0, Width: target.width as f32, Height: target.height as f32, MinDepth: 0.0, MaxDepth: 1.0 };
        let half = D3D11_VIEWPORT { TopLeftX: 0.0, TopLeftY: 0.0, Width: (target.width / 2) as f32, Height: (target.height / 2) as f32, MinDepth: 0.0, MaxDepth: 1.0 };
        unsafe {
            self.context.PSSetShaderResources(0, Some(&[Some(srv.clone())]));
            self.context.OMSetRenderTargets(Some(&[Some(target.luma.clone())]), None::<&ID3D11DepthStencilView>);
            self.context.RSSetViewports(Some(&[full]));
            self.context.PSSetShader(&self.luma, None);
            self.context.Draw(3, 0);

            self.context.OMSetRenderTargets(Some(&[Some(target.chroma.clone())]), None::<&ID3D11DepthStencilView>);
            self.context.RSSetViewports(Some(&[half]));
            self.context.PSSetShader(&self.chroma, None);
            self.context.Draw(3, 0);

            // Let go of the views so pooled textures can be reused or dropped freely.
            self.context.OMSetRenderTargets(None, None::<&ID3D11DepthStencilView>);
            self.context.PSSetShaderResources(0, Some(&[None]));
            self.context.Flush();
        }
        Ok(())
    }
}
