//! H.264 packaging for the wire: Annex B to AVCC, the avcC record, and the SPS colour and
//! reorder hints that decoders (VideoToolbox, WebCodecs) rely on for low latency.

const HIGH_PROFILES: [u8; 11] = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139];

pub fn is_high_profile(profile: u8) -> bool {
    HIGH_PROFILES.contains(&profile)
}

/// One NAL unit, without start code.
pub struct Nal<'a> {
    pub bytes: &'a [u8],
}

impl Nal<'_> {
    pub fn kind(&self) -> u8 {
        self.bytes.first().map_or(0, |b| b & 0x1f)
    }
}

/// Splits an Annex B byte stream into NAL units (start codes are 3 or 4 bytes).
pub fn split_annexb(data: &[u8]) -> Vec<Nal<'_>> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut start: Option<usize> = None;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            if let Some(s) = start {
                let mut e = i;
                // A 4-byte start code's leading zero belongs to the next start code, not the NAL.
                if e > s && data[e - 1] == 0 {
                    e -= 1;
                }
                if e > s {
                    out.push(Nal { bytes: &data[s..e] });
                }
            }
            i += 3;
            start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(s) = start {
        if s < data.len() {
            out.push(Nal { bytes: &data[s..] });
        }
    }
    out
}

pub fn has_idr(nals: &[Nal<'_>]) -> bool {
    nals.iter().any(|n| n.kind() == 5)
}

/// Picture data in AVCC form: 4-byte big-endian lengths instead of start codes.
/// Access unit delimiters, parameter sets, SEI and filler are left out; parameter sets live in avcC.
pub fn to_avcc(nals: &[Nal<'_>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nals.iter().map(|n| n.bytes.len() + 4).sum());
    for n in nals {
        if matches!(n.kind(), 1..=5) {
            out.extend_from_slice(&(n.bytes.len() as u32).to_be_bytes());
            out.extend_from_slice(n.bytes);
        }
    }
    out
}

/// `AVCDecoderConfigurationRecord` (ISO/IEC 14496-15), as decoders expect it.
pub fn avcc_record(sps: &[u8], pps: &[u8]) -> Vec<u8> {
    let profile = sps.get(1).copied().unwrap_or(0x64);
    let compat = sps.get(2).copied().unwrap_or(0);
    let level = sps.get(3).copied().unwrap_or(0x1f);
    let mut out = Vec::with_capacity(16 + sps.len() + pps.len());
    out.extend_from_slice(&[1, profile, compat, level, 0xff, 0xe1]);
    out.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    out.extend_from_slice(sps);
    out.push(1);
    out.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    out.extend_from_slice(pps);
    if is_high_profile(profile) {
        // chroma_format_idc 1 (4:2:0), 8-bit luma and chroma, no extra SPS extensions.
        out.extend_from_slice(&[0xfc | 1, 0xf8 | 0, 0xf8 | 0, 0]);
    }
    out
}

// MARK: - Bitstream editing

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.pos / 8)?;
        let v = (byte >> (7 - (self.pos % 8))) & 1;
        self.pos += 1;
        Some(u32::from(v))
    }
    fn bits(&mut self, n: u32) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n { v = (v << 1) | self.bit()?; }
        Some(v)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 { return None; }
        }
        Some(((1u32 << zeros) - 1) + self.bits(zeros).unwrap_or(0))
    }
    fn se(&mut self) -> Option<i32> {
        let v = self.ue()? as i64;
        Some(if v % 2 == 1 { ((v + 1) / 2) as i32 } else { (-(v / 2)) as i32 })
    }
}

struct BitWriter {
    out: Vec<u8>,
    bit: u8,
    byte: u8,
}

impl BitWriter {
    fn new() -> Self { Self { out: Vec::new(), bit: 0, byte: 0 } }
    fn bit(&mut self, v: u32) {
        self.byte = (self.byte << 1) | ((v & 1) as u8);
        self.bit += 1;
        if self.bit == 8 {
            self.out.push(self.byte);
            self.byte = 0;
            self.bit = 0;
        }
    }
    fn bits(&mut self, v: u32, n: u32) {
        for i in (0..n).rev() { self.bit((v >> i) & 1); }
    }
    fn ue(&mut self, v: u32) {
        let x = v + 1;
        let len = 32 - x.leading_zeros();
        for _ in 0..len - 1 { self.bit(0); }
        self.bits(x, len);
    }
    /// rbsp_trailing_bits: a one bit, then zeros to the byte boundary.
    fn trailing(&mut self) {
        self.bit(1);
        while self.bit != 0 { self.bit(0); }
    }
    fn finish(mut self) -> Vec<u8> {
        if self.bit != 0 {
            self.byte <<= 8 - self.bit;
            self.out.push(self.byte);
        }
        self.out
    }
}

/// Removes emulation prevention bytes (00 00 03 -> 00 00).
fn to_rbsp(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &b in nal {
        if zeros == 2 && b == 3 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

/// Inserts emulation prevention bytes again.
fn from_rbsp(rbsp: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rbsp.len() + rbsp.len() / 64);
    let mut zeros = 0;
    for &b in rbsp {
        if zeros == 2 && b <= 3 {
            out.push(3);
            zeros = 0;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

/// Where the VUI sits in an SPS, and what it says about colour.
#[derive(Debug, Clone, PartialEq)]
struct VuiInfo {
    /// Bit position of the vui_parameters_present_flag.
    flag_pos: usize,
    has_vui: bool,
    /// Bit position just after the flag.
    after_flag: usize,
    /// [start, end) of aspect_ratio + overscan, which are kept as they are.
    keep: (usize, usize),
    video_signal: Option<VideoSignal>,
    /// Top and bottom chroma sample location types, when present.
    chroma_loc: Option<(u32, u32)>,
    timing_present: bool,
    /// [start, end) of the timing info block.
    timing: (usize, usize),
    /// Position of the bitstream_restriction_flag (if the VUI is present).
    restriction_pos: usize,
}

#[derive(Debug, Clone, PartialEq)]
struct VideoSignal {
    present: bool,
    format: u32,
    full_range: bool,
    primaries: u32,
    transfer: u32,
    matrix: u32,
}

/// Parses enough of an SPS RBSP (after the NAL header byte) to find the VUI.
fn parse_vui(rbsp: &[u8]) -> Option<VuiInfo> {
    let mut r = BitReader::new(rbsp);
    let profile = r.bits(8)?;
    r.bits(8)?; // constraint flags
    r.bits(8)?; // level
    r.ue()?; // sps id
    let mut chroma_format = 1;
    let mut separate_planes = false;
    if is_high_profile(profile as u8) {
        chroma_format = r.ue()?;
        if chroma_format == 3 { separate_planes = r.bit()? == 1; }
        r.ue()?; // bit_depth_luma_minus8
        r.ue()?; // bit_depth_chroma_minus8
        r.bit()?; // qpprime_y_zero_transform_bypass_flag
        if r.bit()? == 1 {
            let n = if chroma_format != 3 { 8 } else { 12 };
            for i in 0..n {
                if r.bit()? == 1 {
                    let size = if i < 6 { 16 } else { 64 };
                    let mut last = 8i32;
                    let mut next = 8i32;
                    for _ in 0..size {
                        if next != 0 { next = (last + r.se()? + 256) % 256; }
                        last = if next == 0 { last } else { next };
                    }
                }
            }
        }
    }
    r.ue()?; // log2_max_frame_num_minus4
    let poc = r.ue()?;
    if poc == 0 {
        r.ue()?;
    } else if poc == 1 {
        r.bit()?;
        r.se()?;
        r.se()?;
        let n = r.ue()?;
        for _ in 0..n.min(256) { r.se()?; }
    }
    r.ue()?; // max_num_ref_frames
    r.bit()?; // gaps_in_frame_num_value_allowed_flag
    r.ue()?; // pic_width_in_mbs_minus1
    r.ue()?; // pic_height_in_map_units_minus1
    let frame_mbs_only = r.bit()?;
    if frame_mbs_only == 0 { r.bit()?; }
    r.bit()?; // direct_8x8_inference_flag
    if r.bit()? == 1 {
        r.ue()?; r.ue()?; r.ue()?; r.ue()?;
    }
    let flag_pos = r.pos;
    if r.bit()? == 0 {
        return Some(VuiInfo {
            flag_pos, has_vui: false, after_flag: r.pos, keep: (r.pos, r.pos), video_signal: None,
            chroma_loc: None, timing_present: false, timing: (r.pos, r.pos), restriction_pos: r.pos,
        });
    }
    let after_flag = r.pos;
    // aspect_ratio_info_present_flag
    if r.bit()? == 1 {
        let idc = r.bits(8)?;
        if idc == 255 { r.bits(16)?; r.bits(16)?; }
    }
    // overscan_info_present_flag
    if r.bit()? == 1 { r.bit()?; }
    let keep_end = r.pos;
    let video_signal = if r.bit()? == 1 {
        let format = r.bits(3)?;
        let full_range = r.bit()? == 1;
        let (primaries, transfer, matrix) = if r.bit()? == 1 { (r.bits(8)?, r.bits(8)?, r.bits(8)?) } else { (2, 2, 2) };
        Some(VideoSignal { present: true, format, full_range, primaries, transfer, matrix })
    } else {
        Some(VideoSignal { present: false, format: 5, full_range: false, primaries: 2, transfer: 2, matrix: 2 })
    };
    let chroma_loc = if r.bit()? == 1 { Some((r.ue()?, r.ue()?)) } else { None };
    let timing_present = r.bit()? == 1;
    let timing_start = r.pos;
    if timing_present {
        r.bits(32)?; r.bits(32)?; r.bit()?;
    }
    let timing = (timing_start, r.pos);
    let nal_hrd = r.bit()? == 1;
    if nal_hrd { skip_hrd(&mut r)?; }
    let vcl_hrd = r.bit()? == 1;
    if vcl_hrd { skip_hrd(&mut r)?; }
    if nal_hrd || vcl_hrd { r.bit()?; }
    let _ = (separate_planes, chroma_format);
    r.bit()?; // pic_struct_present_flag
    let restriction_pos = r.pos;
    Some(VuiInfo {
        flag_pos, has_vui: true, after_flag, keep: (after_flag, keep_end), video_signal, chroma_loc,
        timing_present, timing, restriction_pos,
    })
}

fn skip_hrd(r: &mut BitReader<'_>) -> Option<()> {
    let count = r.ue()?;
    if count > 31 { return None; }
    r.bits(4)?;
    r.bits(4)?;
    for _ in 0..=count {
        r.ue()?;
        r.ue()?;
        r.bit()?;
    }
    r.bits(5)?; r.bits(5)?; r.bits(5)?; r.bits(5)?;
    Some(())
}

/// Copies a bit range from one RBSP to a writer.
fn copy_bits(src: &[u8], from: usize, to: usize, w: &mut BitWriter) {
    let r = BitReader { data: src, pos: from };
    let mut r = r;
    for _ in from..to {
        match r.bit() {
            Some(b) => w.bit(b),
            None => w.bit(0),
        }
    }
}

/// Rewrites an SPS so decoders know the stream is BT.709 limited range and needs no frame reordering.
/// Returns the new NAL unit (header byte included), or the input unchanged if it cannot be parsed.
pub fn rewrite_sps(nal: &[u8]) -> Vec<u8> {
    if nal.len() < 4 { return nal.to_vec(); }
    let rbsp = to_rbsp(&nal[1..]);
    let Some(info) = parse_vui(&rbsp) else { return nal.to_vec(); };
    let mut w = BitWriter::new();
    copy_bits(&rbsp, 0, info.flag_pos, &mut w);
    w.bit(1); // vui_parameters_present_flag
    if info.has_vui {
        copy_bits(&rbsp, info.keep.0, info.keep.1, &mut w);
    } else {
        w.bit(0); // aspect_ratio_info_present_flag
        w.bit(0); // overscan_info_present_flag
    }
    // video_signal_type_present_flag = 1: BT.709 primaries, transfer and matrix, limited (video) range.
    w.bit(1);
    w.bits(5, 3); // unspecified video format
    w.bit(0); // video_full_range_flag = 0
    w.bit(1); // colour_description_present_flag
    w.bits(1, 8); // colour_primaries = 1 (BT.709)
    w.bits(1, 8); // transfer_characteristics = 1
    w.bits(1, 8); // matrix_coefficients = 1
    match info.chroma_loc {
        Some((top, bottom)) => { w.bit(1); w.ue(top); w.ue(bottom); }
        None => w.bit(0),
    }
    if info.has_vui && info.timing_present {
        w.bit(1);
        copy_bits(&rbsp, info.timing.0, info.timing.1, &mut w);
    } else {
        w.bit(0);
    }
    w.bit(0); // nal_hrd_parameters_present_flag
    w.bit(0); // vcl_hrd_parameters_present_flag
    w.bit(0); // pic_struct_present_flag
    // bitstream_restriction_flag = 1: no reordering, small DPB.
    w.bit(1);
    w.bit(0); // motion_vectors_over_pic_boundaries_flag
    w.ue(0); // max_bytes_per_pic_denom
    w.ue(0); // max_bits_per_mb_denom
    w.ue(16); // log2_max_mv_length_horizontal
    w.ue(16); // log2_max_mv_length_vertical
    w.ue(0); // max_num_reorder_frames
    w.ue(1); // max_dec_frame_buffering
    w.trailing();
    let body = w.finish();
    let mut out = Vec::with_capacity(body.len() + 4);
    out.push(nal[0]);
    out.extend_from_slice(&from_rbsp(&body));
    out
}

/// Keeps the rewritten SPS/PPS and produces the avcC record and the picture data of each access unit.
pub struct Packager {
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
}

pub struct Packaged {
    pub key: bool,
    pub avcc: Vec<u8>,
    pub data: Vec<u8>,
}

impl Packager {
    pub fn new() -> Self { Self { sps: None, pps: None } }

    /// Feeds one access unit in Annex B. Parameter sets seen in it are remembered and rewritten.
    pub fn push(&mut self, annexb: &[u8]) -> Option<Packaged> {
        let nals = split_annexb(annexb);
        if nals.is_empty() { return None; }
        for n in &nals {
            match n.kind() {
                7 => self.sps = Some(rewrite_sps(n.bytes)),
                8 => self.pps = Some(n.bytes.to_vec()),
                _ => {}
            }
        }
        let key = has_idr(&nals);
        if key && (self.sps.is_none() || self.pps.is_none()) { return None; }
        let avcc = if key { avcc_record(self.sps.as_deref()?, self.pps.as_deref()?) } else { Vec::new() };
        let data = to_avcc(&nals);
        if data.is_empty() { return None; }
        Some(Packaged { key, avcc, data })
    }

    /// Parameter sets from the encoder's output type (`MF_MT_MPEG_SEQUENCE_HEADER`), Annex B.
    pub fn set_sequence_header(&mut self, header: &[u8]) {
        for n in split_annexb(header) {
            match n.kind() {
                7 => self.sps = Some(rewrite_sps(n.bytes)),
                8 => self.pps = Some(n.bytes.to_vec()),
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tiny High-profile SPS writer for tests.
    fn sps(vui: Option<VideoSignal>, timing: bool, restriction: bool) -> Vec<u8> {
        let mut w = BitWriter::new();
        w.bits(100, 8); w.bits(0, 8); w.bits(51, 8); w.ue(0);
        w.ue(1); w.ue(0); w.ue(0); w.bit(0); w.bit(0); // chroma 4:2:0, 8-bit, no scaling matrix
        w.ue(4); w.ue(0); w.ue(0); w.ue(1);
        w.bit(0); // gaps_in_frame_num_value_allowed_flag
        w.ue(119); w.ue(67); w.bit(1); w.bit(1);
        w.bit(0); // frame_cropping_flag
        match vui {
            None => w.bit(0),
            Some(v) => {
                w.bit(1);
                w.bit(1); w.bits(1, 8); // aspect ratio 1:1
                w.bit(0); // overscan
                if v.present {
                    w.bit(1); w.bits(v.format, 3); w.bit(v.full_range as u32);
                    w.bit(1); w.bits(v.primaries, 8); w.bits(v.transfer, 8); w.bits(v.matrix, 8);
                } else { w.bit(0); }
                w.bit(0); // chroma loc
                if timing { w.bit(1); w.bits(0x1234, 32); w.bits(1, 32); w.bit(1); } else { w.bit(0); }
                w.bit(0); w.bit(0); // hrd
                w.bit(0); // pic_struct_present_flag
                w.bit(restriction as u32);
                if restriction {
                    w.bit(0); w.ue(0); w.ue(0); w.ue(16); w.ue(16); w.ue(2); w.ue(4);
                }
            }
        }
        w.trailing();
        let mut nal = vec![0x67];
        nal.extend_from_slice(&from_rbsp(&w.finish()));
        nal
    }

    fn parse_restriction(nal: &[u8]) -> (VideoSignal, bool, u32, u32, bool, bool) {
        let rbsp = to_rbsp(&nal[1..]);
        let info = parse_vui(&rbsp).unwrap();
        let mut r = BitReader { data: &rbsp, pos: info.restriction_pos };
        let present = r.bit().unwrap() == 1;
        let (mut reorder, mut dpb) = (99, 99);
        if present {
            r.bit().unwrap(); r.ue().unwrap(); r.ue().unwrap(); r.ue().unwrap(); r.ue().unwrap();
            reorder = r.ue().unwrap(); dpb = r.ue().unwrap();
        }
        (info.video_signal.unwrap(), info.timing_present, info.chroma_loc.map(|c| c.0).unwrap_or(9), reorder, dpb == 1, present)
    }

    #[test]
    fn sps_without_vui_gets_bt709_and_no_reordering() {
        let out = rewrite_sps(&sps(None, false, false));
        let (v, timing, _, reorder, small_dpb, present) = parse_restriction(&out);
        assert_eq!(v, VideoSignal { present: true, format: 5, full_range: false, primaries: 1, transfer: 1, matrix: 1 });
        assert!(!timing);
        assert_eq!((reorder, small_dpb, present), (0, true, true));
        assert_eq!(out[0], 0x67);
        // The picture size fields before the VUI are untouched.
        let before = to_rbsp(&sps(None, false, false)[1..]);
        let after = to_rbsp(&out[1..]);
        assert_eq!(&before[..8], &after[..8]);
    }

    #[test]
    fn existing_vui_is_replaced_but_timing_kept() {
        let original = sps(Some(VideoSignal { present: true, format: 5, full_range: true, primaries: 5, transfer: 6, matrix: 6 }), true, true);
        let out = rewrite_sps(&original);
        let (v, timing, _, reorder, _, _) = parse_restriction(&out);
        assert_eq!((v.primaries, v.transfer, v.matrix, v.full_range), (1, 1, 1, false));
        assert!(timing, "timing info survives");
        assert_eq!(reorder, 0);
        let rbsp = to_rbsp(&out[1..]);
        // timing: num_units_in_tick = 0x1234 is still there.
        let info = parse_vui(&rbsp).unwrap();
        let mut r = BitReader { data: &rbsp, pos: info.timing.0 };
        assert_eq!(r.bits(32).unwrap(), 0x1234);
        assert_eq!(r.bits(32).unwrap(), 1);
    }

    #[test]
    fn emulation_prevention_round_trip() {
        let raw: Vec<u8> = vec![0, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, 0, 0];
        let escaped = from_rbsp(&raw);
        assert_eq!(escaped, vec![0, 0, 3, 0, 0, 3, 1, 0, 0, 3, 2, 0, 0, 3, 3, 0, 0, 3, 0, 0]);
        assert_eq!(to_rbsp(&escaped), raw);
    }

    #[test]
    fn annexb_splits_and_converts_to_avcc() {
        // 4-byte start code, then 3-byte, with AUD, SPS, PPS, SEI, IDR and a trailing zero.
        let mut stream = vec![0, 0, 0, 1, 0x09, 0x10];
        stream.extend_from_slice(&[0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33]);
        stream.extend_from_slice(&[0, 0, 1, 0x68, 0xee, 0x3c, 0x80]);
        stream.extend_from_slice(&[0, 0, 0, 1, 0x06, 0x05, 0x01]);
        stream.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21, 0xa0]);
        stream.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x9a, 0x22]);
        let nals = split_annexb(&stream);
        assert_eq!(nals.iter().map(|n| n.kind()).collect::<Vec<_>>(), vec![9, 7, 8, 6, 5, 1]);
        assert!(has_idr(&nals));
        let avcc = to_avcc(&nals);
        assert_eq!(avcc, vec![0, 0, 0, 5, 0x65, 0x88, 0x84, 0x21, 0xa0, 0, 0, 0, 3, 0x41, 0x9a, 0x22]);
    }

    #[test]
    fn avcc_record_layout_for_high_profile() {
        let rec = avcc_record(&[0x67, 0x64, 0x00, 0x33, 0xac], &[0x68, 0xee, 0x3c, 0x80]);
        assert_eq!(&rec[..6], &[1, 0x64, 0x00, 0x33, 0xff, 0xe1]);
        assert_eq!(&rec[6..8], &[0, 5]);
        assert_eq!(&rec[8..13], &[0x67, 0x64, 0x00, 0x33, 0xac]);
        assert_eq!(&rec[13..16], &[1, 0, 4]);
        assert_eq!(&rec[16..20], &[0x68, 0xee, 0x3c, 0x80]);
        assert_eq!(&rec[20..], &[0xfd, 0xf8, 0xf8, 0]);
        // Baseline has no extension bytes.
        let base = avcc_record(&[0x67, 0x42, 0xc0, 0x1f], &[0x68, 0xce]);
        assert_eq!(base.len(), 6 + 2 + 4 + 1 + 2 + 2);
        assert_eq!(base[1], 0x42);
    }

    #[test]
    fn packager_emits_avcc_only_on_keyframes() {
        let mut p = Packager::new();
        let sps_nal = sps(None, false, false);
        let mut key = vec![0, 0, 0, 1, 0x09, 0x10, 0, 0, 0, 1];
        key.extend_from_slice(&sps_nal);
        key.extend_from_slice(&[0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
        let first = p.push(&key).unwrap();
        assert!(first.key);
        assert_eq!(&first.avcc[..4], &[1, 100, 0, 51]);
        assert_eq!(first.data, vec![0, 0, 0, 3, 0x65, 0x88, 0x84]);
        let delta = p.push(&[0, 0, 1, 0x41, 0x9a, 0x22]).unwrap();
        assert!(!delta.key);
        assert!(delta.avcc.is_empty());
        assert_eq!(delta.data, vec![0, 0, 0, 3, 0x41, 0x9a, 0x22]);
    }
}
