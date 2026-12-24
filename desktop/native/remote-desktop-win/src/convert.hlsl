// Converts a captured desktop image (BGRA8, or FP16 scRGB for HDR) to NV12, BT.709 limited range.
// A display that is rotated is turned upright here, and downscaling averages over the whole footprint.

cbuffer Params : register(b0) {
    float2 srcSize;   // captured surface in pixels, native (unrotated) orientation
    float2 dstSize;   // output size in pixels
    uint rotation;    // 0, 1, 2, 3 = upright is the surface turned 0, 90, 180, 270 degrees clockwise
    uint hdr;         // 0 = 8-bit, 1 = FP16 scRGB (linear, 1.0 = 80 nits)
    float sdrWhite;   // nits that map to SDR white in scRGB
    uint pad;
};

Texture2D<float4> source : register(t0);
SamplerState linearClamp : register(s0);

struct VSOut {
    float4 pos : SV_Position;
};

VSOut VSMain(uint id : SV_VertexID) {
    VSOut o;
    float2 p = float2((id << 1) & 2, id & 2);
    o.pos = float4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
    return o;
}

// Destination UV to source UV.
float2 sourceUV(float2 d) {
    if (rotation == 1) return float2(d.y, 1.0 - d.x);
    if (rotation == 2) return float2(1.0 - d.x, 1.0 - d.y);
    if (rotation == 3) return float2(1.0 - d.y, d.x);
    return d;
}

float3 displayRGB(float4 s) {
    float3 c = s.rgb;
    if (hdr == 1) {
        c = saturate(max(c, 0.0) * (80.0 / max(sdrWhite, 1.0)));
        c = lerp(c * 12.92, 1.055 * pow(c, 1.0 / 2.4) - 0.055, step(0.0031308, c));
    }
    return c;
}

// Average of the source pixels covered by a destination sample at UV `d` with half extent `half`.
float3 average(float2 d, float2 halfExtent) {
    float2 a = sourceUV(d + float2(-halfExtent.x, -halfExtent.y));
    float2 b = sourceUV(d + float2( halfExtent.x, -halfExtent.y));
    float2 c = sourceUV(d + float2(-halfExtent.x,  halfExtent.y));
    float2 e = sourceUV(d + float2( halfExtent.x,  halfExtent.y));
    float2 lo = saturate(min(min(a, b), min(c, e)));
    float2 hi = saturate(max(max(a, b), max(c, e)));
    float w = (hi.x - lo.x) * srcSize.x;
    float h = (hi.y - lo.y) * srcSize.y;
    int nx = clamp((int)ceil(w - 0.05), 1, 4);
    int ny = clamp((int)ceil(h - 0.05), 1, 4);
    float2 stepUV = (hi - lo) / float2(nx, ny);
    float3 sum = 0.0;
    for (int y = 0; y < ny; y++) {
        for (int x = 0; x < nx; x++) {
            float2 uv = lo + (float2(x, y) + 0.5) * stepUV;
            sum += displayRGB(source.SampleLevel(linearClamp, uv, 0));
        }
    }
    return sum / float(nx * ny);
}

float4 LumaMain(VSOut i) : SV_Target {
    float2 d = i.pos.xy / dstSize;
    float3 rgb = average(d, 0.5 / dstSize);
    float y = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    return float4((16.0 + 219.0 * y) / 255.0, 0.0, 0.0, 1.0);
}

float4 ChromaMain(VSOut i) : SV_Target {
    float2 d = i.pos.xy * 2.0 / dstSize;   // this plane is half the size: one sample covers 2x2 pixels
    float3 rgb = average(d, 1.0 / dstSize);
    float y = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float cb = (rgb.b - y) / 1.8556;
    float cr = (rgb.r - y) / 1.5748;
    return float4((128.0 + 224.0 * cb) / 255.0, (128.0 + 224.0 * cr) / 255.0, 0.0, 1.0);
}
