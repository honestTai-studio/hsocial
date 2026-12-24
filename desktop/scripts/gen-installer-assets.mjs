#!/usr/bin/env node
/**
 * Generate macOS (.dmg) and Windows (NSIS .exe + WiX .msi) installer assets for hsocial.
 * Reads product version from desktop/src-tauri/tauri.conf.json and uses the real app icon
 * from desktop/src-tauri/icons/icon.png so every installer shares the exact Studio Light /
 * Obsidian + Fox Orange (#f2581b) brand language.
 *
 * Outputs (under desktop/src-tauri/installer/):
 *   macos/dmg-background.png               1320x840 @ 144 DPI (= 660x420 pt Retina)
 *   macos/volume-icon.icns                 macOS multi-res volume icon (generated on macOS)
 *   windows/nsis-sidebar.bmp               164x314  24-bit RGB BMP (4x supersampled)
 *   windows/nsis-header.bmp                150x57   24-bit RGB BMP (4x supersampled)
 *   windows/nsis-uninstaller-header.bmp    150x57   24-bit RGB BMP (4x supersampled)
 *   windows/wix-dialog.bmp                 493x312  24-bit RGB BMP (3x supersampled)
 *   windows/wix-banner.bmp                 493x58   24-bit RGB BMP (3x supersampled)
 *   windows/installer.ico                  Multi-res ICO (16/24/32/48/64/256)
 *   windows/uninstaller.ico                Multi-res ICO (16/24/32/48/64/256)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');
const ICON_PATH = path.join(TAURI_DIR, 'icons', 'icon.png');
const OUT_MAC = path.join(TAURI_DIR, 'installer', 'macos');
const OUT_WIN = path.join(TAURI_DIR, 'installer', 'windows');

fs.mkdirSync(OUT_MAC, { recursive: true });
fs.mkdirSync(OUT_WIN, { recursive: true });

const tauriConf = JSON.parse(fs.readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8'));
const VERSION = `v${tauriConf.version || '0.6.0'}`;

// ---------------------------------------------------------------------------
// 1. Register crisp system fonts (macOS SF Pro / PingFang / SF Mono, with clean fallbacks)
// ---------------------------------------------------------------------------
function registerFonts() {
  const candidates = [
    ['/System/Library/Fonts/SFNS.ttf', 'SFPro'],
    ['/System/Library/Fonts/SFNSMono.ttf', 'SFMono'],
    ['/System/Library/Fonts/Hiragino Sans GB.ttc', 'HiraginoCN'],
  ];

  // Locate macOS PingFang.ttc if present in MobileAsset
  try {
    const assetRoot = '/System/Library/AssetsV2/com_apple_MobileAsset_Font8';
    if (fs.existsSync(assetRoot)) {
      for (const dir of fs.readdirSync(assetRoot)) {
        const p = path.join(assetRoot, dir, 'AssetData', 'PingFang.ttc');
        if (fs.existsSync(p)) {
          candidates.unshift([p, 'PingFangSC']);
          break;
        }
      }
    }
  } catch {
    // fallback silently
  }

  for (const [fontPath, alias] of candidates) {
    if (fs.existsSync(fontPath)) {
      try {
        GlobalFonts.registerFromPath(fontPath, alias);
      } catch {
        // ignore if already loaded or unsupported collection
      }
    }
  }
}

registerFonts();

const FONT_SANS = '"SFPro", "PingFangSC", "Hiragino Sans GB", "Helvetica Neue", Arial, sans-serif';
const FONT_CN = '"PingFangSC", "Hiragino Sans GB", "SFPro", "Helvetica Neue", Arial, sans-serif';
const FONT_MONO = '"SFMono", "Menlo", Consolas, monospace';

// ---------------------------------------------------------------------------
// 2. Binary Encoders: PNG pHYs (144 DPI), 24-bit RGB BMP, Multi-res ICO, macOS ICNS
// ---------------------------------------------------------------------------
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function setPngDpi(pngBuf, dpi) {
  const ppm = Math.round(dpi / 0.0254); // 144 DPI -> 5669 pixels per meter
  const chunkType = Buffer.from('pHYs', 'ascii');
  const chunkData = Buffer.alloc(9);
  chunkData.writeUInt32BE(ppm, 0);
  chunkData.writeUInt32BE(ppm, 4);
  chunkData.writeUInt8(1, 8); // unit = meter

  const chunkLen = Buffer.alloc(4);
  chunkLen.writeUInt32BE(9, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([chunkType, chunkData])), 0);
  const physChunk = Buffer.concat([chunkLen, chunkType, chunkData, crcBuf]);

  // Insert right after IHDR chunk (8 byte sig + 4 len + 4 type + 13 data + 4 crc = 33 bytes)
  const out = [];
  out.push(pngBuf.subarray(0, 8));
  let offset = 8;
  let inserted = false;
  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const end = offset + 12 + len;
    if (type !== 'pHYs') {
      out.push(pngBuf.subarray(offset, end));
    }
    if (type === 'IHDR' && !inserted) {
      out.push(physChunk);
      inserted = true;
    }
    offset = end;
  }
  return Buffer.concat(out);
}

/**
 * Downsample a high-res canvas smoothly to target (w x h) and encode as
 * standard 24-bit uncompressed Windows RGB BMP (BITMAPINFOHEADER, bottom-up).
 */
function canvasToBmp24(srcCanvas, targetW, targetH, bgHex = '#ffffff') {
  const dst = createCanvas(targetW, targetH);
  const ctx = dst.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(srcCanvas, 0, 0, targetW, targetH);

  const rgba = ctx.getImageData(0, 0, targetW, targetH).data;
  const rowStride = (targetW * 3 + 3) & ~3;
  const pixelDataSize = rowStride * targetH;
  const fileSize = 54 + pixelDataSize;
  const buf = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(targetW, 18);
  buf.writeInt32LE(targetH, 22); // positive = bottom-up
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // 24-bit RGB (no alpha, 100% NSIS & WiX safe)
  buf.writeUInt32LE(0, 30); // BI_RGB uncompressed
  buf.writeUInt32LE(pixelDataSize, 34);
  buf.writeInt32LE(3780, 38); // 96 DPI X
  buf.writeInt32LE(3780, 42); // 96 DPI Y
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);

  for (let y = 0; y < targetH; y++) {
    const srcY = targetH - 1 - y;
    const dstRow = 54 + y * rowStride;
    for (let x = 0; x < targetW; x++) {
      const i = (srcY * targetW + x) * 4;
      const o = dstRow + x * 3;
      buf[o] = rgba[i + 2]; // B
      buf[o + 1] = rgba[i + 1]; // G
      buf[o + 2] = rgba[i]; // R
    }
  }
  return buf;
}

/**
 * Pack PNG frames (16, 24, 32, 48, 64, 256) into a Windows .ico container
 * matching desktop/src-tauri/icons/icon.ico's exact format.
 */
function buildIcoFromCanvas(srcCanvas, sizes = [16, 24, 32, 48, 64, 256]) {
  const frames = sizes.map((size) => {
    const c = createCanvas(size, size);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(srcCanvas, 0, 0, size, size);
    return { size, png: c.toBuffer('image/png') };
  });

  const headerSize = 6 + frames.length * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(frames.length, 4);

  let offset = headerSize;
  frames.forEach((f, idx) => {
    const pos = 6 + idx * 16;
    header.writeUInt8(f.size >= 256 ? 0 : f.size, pos);
    header.writeUInt8(f.size >= 256 ? 0 : f.size, pos + 1);
    header.writeUInt8(0, pos + 2);
    header.writeUInt8(0, pos + 3);
    header.writeUInt16LE(1, pos + 4); // planes
    header.writeUInt16LE(32, pos + 6); // 32 bpp
    header.writeUInt32LE(f.png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += f.png.length;
  });

  return Buffer.concat([header, ...frames.map((f) => f.png)]);
}

function buildIcnsFromCanvas(srcCanvas, outPath) {
  if (process.platform !== 'darwin') return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsocial-icns-'));
  const iconset = path.join(tmpDir, 'volume.iconset');
  fs.mkdirSync(iconset);
  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  try {
    for (const [name, size] of specs) {
      const c = createCanvas(size, size);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(srcCanvas, 0, 0, size, size);
      fs.writeFileSync(path.join(iconset, name), c.toBuffer('image/png'));
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', outPath], { stdio: 'inherit' });
    return true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Shared Vector Drawing Primitives
// ---------------------------------------------------------------------------
function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawMiniBadge(ctx, x, y, size, muted = false) {
  ctx.save();
  roundRectPath(ctx, x, y, size, size, size * 0.26);
  const grad = ctx.createLinearGradient(x, y, x, y + size);
  if (muted) {
    grad.addColorStop(0, '#525666');
    grad.addColorStop(1, '#3b3e4c');
  } else {
    grad.addColorStop(0, '#222536');
    grad.addColorStop(1, '#12131c');
  }
  ctx.fillStyle = grad;
  ctx.fill();

  // Crisp letter 'h'
  ctx.fillStyle = muted ? '#e4e5ec' : '#ffffff';
  ctx.font = `800 ${size * 0.65}px ${FONT_SANS}`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillText('h', x + size * 0.25, y + size * 0.74);

  // Luminous Fox Orange dot (or cool slate for muted)
  if (!muted) {
    const glow = ctx.createRadialGradient(
      x + size * 0.75,
      y + size * 0.30,
      0,
      x + size * 0.75,
      y + size * 0.30,
      size * 0.24,
    );
    glow.addColorStop(0, 'rgba(255, 96, 26, 0.75)');
    glow.addColorStop(1, 'rgba(255, 96, 26, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x + size * 0.75, y + size * 0.30, size * 0.24, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = muted ? '#a1a1aa' : '#ff5a10';
  ctx.beginPath();
  ctx.arc(x + size * 0.75, y + size * 0.30, size * 0.11, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Create a cool-slate desaturated version of the real app icon so uninstaller
 * icons and headers preserve the exact geometric `h·` brand mark.
 */
function createDesaturatedIcon(appIcon, size = 512) {
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(appIcon, 0, 0, size, size);
  const img = ctx.getImageData(0, 0, size, size);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    // Lift deep obsidian slightly into refined cool slate while keeping white h crisp
    const lifted = Math.min(242, Math.round(lum * 0.78 + 46));
    d[i] = Math.max(0, lifted - 3);
    d[i + 1] = lifted;
    d[i + 2] = Math.min(255, lifted + 8);
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/**
 * Draw the obsidian architectural left panel shared between NSIS Sidebar (164x314)
 * and WiX Dialog left column (164x312). Drawn in logical pixels at scale `s`.
 */
function drawObsidianSidebarPanel(ctx, w, h, appIcon, subtitleMode = 'nsis') {
  // Base vertical obsidian gradient
  const bg = ctx.createLinearGradient(0, 0, w * 0.2, h);
  bg.addColorStop(0, '#10121c');
  bg.addColorStop(0.55, '#151826');
  bg.addColorStop(1, '#1a1e2e');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Warm Fox Orange zenith radial glow
  const glow = ctx.createRadialGradient(w * 0.5, h * 0.16, 4, w * 0.5, h * 0.16, w * 0.92);
  glow.addColorStop(0, 'rgba(242, 88, 27, 0.34)');
  glow.addColorStop(0.55, 'rgba(242, 88, 27, 0.08)');
  glow.addColorStop(1, 'rgba(242, 88, 27, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // Subtle architectural dot grid
  ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
  for (let gx = 10; gx < w; gx += 14) {
    for (let gy = 10; gy < h; gy += 14) {
      ctx.beginPath();
      ctx.arc(gx, gy, 0.75, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Real hsocial app icon centered near top
  const iconDraw = 62;
  ctx.drawImage(appIcon, (w - iconDraw) / 2, 24, iconDraw, iconDraw);

  // Brand wordmark
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 18px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('hsocial', w / 2, 106);

  // Bilingual compact subtitle
  ctx.fillStyle = '#e5e7eb';
  ctx.font = `500 10px ${FONT_CN}`;
  ctx.fillText('私有 AI Agent 工作台', w / 2, 122);

  ctx.fillStyle = '#8b92a6';
  ctx.font = `600 8.2px ${FONT_MONO}`;
  ctx.fillText(subtitleMode === 'wix' ? 'ENTERPRISE MSI' : 'AI AGENT WORKBENCH', w / 2, 136);

  // Precision multi-device mesh graphic (symmetrical architectural triangle)
  const cx = w / 2;
  const cy = 186;
  const nodes = [
    { x: 34, y: 219, color: '#cbd5e1', label: 'MAC' },
    { x: w - 34, y: 219, color: '#60a5fa', label: 'WIN' },
    { x: cx, y: 247, color: '#e2e8f0', label: 'NODE' },
  ];

  // Outer dashed radar ring
  ctx.save();
  ctx.strokeStyle = 'rgba(242, 88, 27, 0.36)';
  ctx.lineWidth = 1;
  ctx.setLineDash([2.5, 3]);
  ctx.beginPath();
  ctx.arc(cx, cy, 19, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Solid mesh connections
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 1;
  for (const n of nodes) {
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(n.x, n.y);
    ctx.stroke();
  }
  // Dashed peer-to-peer links
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(nodes[0].x, nodes[0].y);
  ctx.lineTo(nodes[2].x, nodes[2].y);
  ctx.lineTo(nodes[1].x, nodes[1].y);
  ctx.stroke();
  ctx.restore();

  // Hub glowing halo + core
  const hubGlow = ctx.createRadialGradient(cx, cy, 1, cx, cy, 14);
  hubGlow.addColorStop(0, 'rgba(242, 88, 27, 0.7)');
  hubGlow.addColorStop(1, 'rgba(242, 88, 27, 0)');
  ctx.fillStyle = hubGlow;
  ctx.beginPath();
  ctx.arc(cx, cy, 14, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#ff5c18';
  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.fill();

  // Peripheral node dots & mono labels
  ctx.font = `600 7.6px ${FONT_MONO}`;
  ctx.textAlign = 'center';
  for (const n of nodes) {
    ctx.fillStyle = n.color;
    ctx.beginPath();
    ctx.arc(n.x, n.y, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#7b8399';
    ctx.fillText(n.label, n.x, n.y + 13);
  }

  // Footer divider + version & security spec
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(20, h - 42);
  ctx.lineTo(w - 20, h - 42);
  ctx.stroke();

  ctx.fillStyle = '#9ca3b8';
  ctx.font = `600 8.8px ${FONT_MONO}`;
  ctx.fillText('Noise IK · E2E', w / 2, h - 25);

  ctx.fillStyle = '#6c7388';
  ctx.font = `500 8.5px ${FONT_MONO}`;
  ctx.fillText(`${VERSION} · hsocial.app`, w / 2, h - 11);

  // Subtle top Fox Orange accent stripe across sidebar
  ctx.fillStyle = '#f2581b';
  ctx.fillRect(0, 0, w, 3);

  // Right-edge separator hairline
  ctx.fillStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.fillRect(w - 1, 0, 1, h);
}

// ---------------------------------------------------------------------------
// 4. Asset Generators
// ---------------------------------------------------------------------------

/** 4.1 macOS DMG Background — Studio Light (白瓷工坊) Bilingual, 1320x840 @ 144 DPI */
function generateMacDmgBackground(appIcon) {
  const W = 660;
  const H = 420;
  const S = 2; // Retina @2x (1320x840 px)
  const canvas = createCanvas(W * S, H * S);
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);

  // Base porcelain gradient
  const baseGrad = ctx.createLinearGradient(0, 0, 0, H);
  baseGrad.addColorStop(0, '#fdfdfe');
  baseGrad.addColorStop(1, '#f3f4f8');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, W, H);

  // Warm Fox Orange zenith ambient wash
  const orangeWash = ctx.createRadialGradient(W * 0.5, -24, 10, W * 0.5, -24, 340);
  orangeWash.addColorStop(0, 'rgba(242, 88, 27, 0.095)');
  orangeWash.addColorStop(0.6, 'rgba(242, 88, 27, 0.025)');
  orangeWash.addColorStop(1, 'rgba(242, 88, 27, 0)');
  ctx.fillStyle = orangeWash;
  ctx.fillRect(0, 0, W, H);

  // Subtle cool studio blue counter-glow on right
  const blueWash = ctx.createRadialGradient(W * 0.84, 52, 8, W * 0.84, 52, 240);
  blueWash.addColorStop(0, 'rgba(37, 99, 235, 0.055)');
  blueWash.addColorStop(1, 'rgba(37, 99, 235, 0)');
  ctx.fillStyle = blueWash;
  ctx.fillRect(0, 0, W, H);

  // Whisper-quiet drafting dot matrix
  ctx.fillStyle = 'rgba(15, 23, 42, 0.06)';
  for (let x = 20; x < W - 10; x += 20) {
    for (let y = 20; y < H - 10; y += 20) {
      ctx.beginPath();
      ctx.arc(x, y, 0.85, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Outer precision studio frame
  roundRectPath(ctx, 16, 14, W - 32, H - 28, 14);
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.065)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Top Header Lockup (y: 28..74) using the real app icon mark
  ctx.drawImage(appIcon, 33, 29, 34, 34);

  ctx.fillStyle = '#161618';
  ctx.font = `700 17px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('hsocial', 71, 51);

  // Version pill
  ctx.font = `600 10.5px ${FONT_MONO}`;
  const verWidth = Math.max(48, Math.ceil(ctx.measureText(VERSION).width) + 16);
  roundRectPath(ctx, 134, 37, verWidth, 19, 9.5);
  ctx.fillStyle = 'rgba(242, 88, 27, 0.10)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(242, 88, 27, 0.28)';
  ctx.lineWidth = 0.85;
  ctx.stroke();
  ctx.fillStyle = '#d9480f';
  ctx.textAlign = 'center';
  ctx.fillText(VERSION, 134 + verWidth / 2, 50);

  // Bilingual subtitle (top-right stacked cleanly)
  ctx.textAlign = 'right';
  ctx.fillStyle = '#3f3f46';
  ctx.font = `600 12px ${FONT_CN}`;
  ctx.fillText('私有跨设备 AI Agent 工作台', 624, 44);
  ctx.fillStyle = '#71717a';
  ctx.font = `500 10px ${FONT_SANS}`;
  ctx.fillText('Private Cross-Device AI Agent Workbench', 624, 59);

  // Header divider hairline
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.075)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(36, 74);
  ctx.lineTo(624, 74);
  ctx.stroke();

  // Dual Pedestals: exact centers (184, 198) and (476, 198), size 134x134 (y=131..265)
  // Leaves generous clear zone for Finder 16pt icon filename labels starting at y≈271!
  const padSize = 134;
  const padY = 198 - padSize / 2; // 131
  const leftX = 184 - padSize / 2; // 117
  const rightX = 476 - padSize / 2; // 409

  // Left Pedestal (soft porcelain dock)
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.055)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 6;
  roundRectPath(ctx, leftX, padY, padSize, padSize, 30);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.fill();
  ctx.restore();
  roundRectPath(ctx, leftX, padY, padSize, padSize, 30);
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.085)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Right Pedestal (dashed drop zone + 4 Fox Orange precision brackets)
  roundRectPath(ctx, rightX, padY, padSize, padSize, 30);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.52)';
  ctx.fill();

  ctx.save();
  roundRectPath(ctx, rightX, padY, padSize, padSize, 30);
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
  ctx.lineWidth = 1.2;
  ctx.setLineDash([5, 5]);
  ctx.stroke();
  ctx.restore();

  // 4 Fox Orange corner arcs matching the exact r=30 squircle perimeter
  ctx.save();
  ctx.strokeStyle = 'rgba(242, 88, 27, 0.78)';
  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  const br = 30;
  const arm = 8;
  // Top-left
  ctx.beginPath();
  ctx.moveTo(rightX, padY + br + arm);
  ctx.lineTo(rightX, padY + br);
  ctx.arcTo(rightX, padY, rightX + br, padY, br);
  ctx.lineTo(rightX + br + arm, padY);
  ctx.stroke();
  // Top-right
  ctx.beginPath();
  ctx.moveTo(rightX + padSize - br - arm, padY);
  ctx.lineTo(rightX + padSize - br, padY);
  ctx.arcTo(rightX + padSize, padY, rightX + padSize, padY + br, br);
  ctx.lineTo(rightX + padSize, padY + br + arm);
  ctx.stroke();
  // Bottom-left
  ctx.beginPath();
  ctx.moveTo(rightX, padY + padSize - br - arm);
  ctx.lineTo(rightX, padY + padSize - br);
  ctx.arcTo(rightX, padY + padSize, rightX + br, padY + padSize, br);
  ctx.lineTo(rightX + br + arm, padY + padSize);
  ctx.stroke();
  // Bottom-right
  ctx.beginPath();
  ctx.moveTo(rightX + padSize - br - arm, padY + padSize);
  ctx.lineTo(rightX + padSize - br, padY + padSize);
  ctx.arcTo(rightX + padSize, padY + padSize, rightX + padSize, padY + padSize - br, br);
  ctx.lineTo(rightX + padSize, padY + padSize - br - arm);
  ctx.stroke();
  ctx.restore();

  // Center Motion Arrow (x=272..386, y=190)
  const arrowY = 186;
  const arrowGrad = ctx.createLinearGradient(272, arrowY, 384, arrowY);
  arrowGrad.addColorStop(0, 'rgba(242, 88, 27, 0.16)');
  arrowGrad.addColorStop(0.55, 'rgba(242, 88, 27, 0.72)');
  arrowGrad.addColorStop(1, '#f2581b');

  ctx.save();
  ctx.strokeStyle = arrowGrad;
  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  ctx.moveTo(272, arrowY);
  ctx.lineTo(378, arrowY);
  ctx.stroke();
  ctx.restore();

  // Double chevron head
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(242, 88, 27, 0.42)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(356, arrowY - 6.5);
  ctx.lineTo(363, arrowY);
  ctx.lineTo(356, arrowY + 6.5);
  ctx.stroke();

  ctx.strokeStyle = '#f2581b';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(369, arrowY - 9);
  ctx.lineTo(379, arrowY);
  ctx.lineTo(369, arrowY + 9);
  ctx.stroke();
  ctx.restore();

  // Bilingual Drag Pill centered under arrow (x=264..396, y=214..252)
  roundRectPath(ctx, 264, 214, 132, 38, 12);
  ctx.fillStyle = 'rgba(242, 88, 27, 0.08)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(242, 88, 27, 0.22)';
  ctx.lineWidth = 0.9;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#c2410c';
  ctx.font = `600 11px ${FONT_CN}`;
  ctx.fillText('拖入右侧完成安装', 330, 230);
  ctx.fillStyle = '#71717a';
  ctx.font = `500 9.5px ${FONT_SANS}`;
  ctx.fillText('Drag to Applications', 330, 244.5);

  // Bottom Quiet Trust Strip (y: 366..402)
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.075)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(36, 366);
  ctx.lineTo(624, 366);
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = '#63636e';
  ctx.font = `500 10.5px ${FONT_CN}`;
  ctx.fillText('macOS 14+ · Apple Silicon & Intel · Noise IK 端到端加密 / E2E', 36, 387);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#71717a';
  ctx.font = `500 10.5px ${FONT_MONO}`;
  ctx.fillText('AGPL-3.0 · hsocial.app', 624, 387);

  // Encode PNG with 144 DPI pHYs metadata
  const rawPng = canvas.toBuffer('image/png');
  const dpiPng = setPngDpi(rawPng, 144);
  const outPath = path.join(OUT_MAC, 'dmg-background.png');
  fs.writeFileSync(outPath, dpiPng);
  return { outPath, bytes: dpiPng.length };
}

/** 4.2 macOS Mounted Volume Icon (.icns) */
function generateMacVolumeIcon(appIcon) {
  const S = 1024;
  const canvas = createCanvas(S, S);
  const ctx = canvas.getContext('2d');

  // Subtle drop shadow under aluminum drive
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.24)';
  ctx.shadowBlur = 46;
  ctx.shadowOffsetY = 24;
  roundRectPath(ctx, 112, 118, 800, 770, 148);
  const bodyGrad = ctx.createLinearGradient(0, 118, 0, 888);
  bodyGrad.addColorStop(0, '#f7f8fb');
  bodyGrad.addColorStop(0.62, '#dfe2eb');
  bodyGrad.addColorStop(1, '#c5cad7');
  ctx.fillStyle = bodyGrad;
  ctx.fill();
  ctx.restore();

  // Inner metallic rim highlight
  roundRectPath(ctx, 116, 122, 792, 762, 144);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.lineWidth = 8;
  ctx.stroke();

  roundRectPath(ctx, 112, 118, 800, 770, 148);
  ctx.strokeStyle = 'rgba(100, 110, 130, 0.35)';
  ctx.lineWidth = 4;
  ctx.stroke();

  // Machined bottom front lip
  ctx.save();
  roundRectPath(ctx, 112, 118, 800, 770, 148);
  ctx.clip();
  const lipGrad = ctx.createLinearGradient(0, 700, 0, 888);
  lipGrad.addColorStop(0, '#a3abbd');
  lipGrad.addColorStop(1, '#7f879a');
  ctx.fillStyle = lipGrad;
  ctx.fillRect(112, 706, 800, 190);
  // Crisp metallic seam line
  ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
  ctx.fillRect(112, 706, 800, 4);
  ctx.restore();

  // Front drive slot
  roundRectPath(ctx, 300, 776, 320, 44, 22);
  ctx.fillStyle = '#474e61';
  ctx.fill();

  // Luminous Fox Orange status LED on front lip
  const ledGlow = ctx.createRadialGradient(742, 798, 4, 742, 798, 52);
  ledGlow.addColorStop(0, 'rgba(255, 92, 24, 0.85)');
  ledGlow.addColorStop(1, 'rgba(255, 92, 24, 0)');
  ctx.fillStyle = ledGlow;
  ctx.beginPath();
  ctx.arc(742, 798, 52, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ff5a10';
  ctx.beginPath();
  ctx.arc(742, 798, 22, 0, Math.PI * 2);
  ctx.fill();

  // Recessed embossed real hsocial app icon on drive top deck
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.18)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 10;
  ctx.drawImage(appIcon, 282, 196, 460, 460);
  ctx.restore();

  const outPath = path.join(OUT_MAC, 'volume-icon.icns');
  const ok = buildIcnsFromCanvas(canvas, outPath);
  return { outPath, generated: ok };
}

/** 4.3 Windows NSIS Sidebar BMP (164 x 314 px, 24-bit RGB, 4x supersampled) */
function generateNsisSidebar(appIcon) {
  const W = 164;
  const H = 314;
  const S = 4;
  const canvas = createCanvas(W * S, H * S);
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);
  drawObsidianSidebarPanel(ctx, W, H, appIcon, 'nsis');

  const bmp = canvasToBmp24(canvas, W, H, '#11131d');
  const outPath = path.join(OUT_WIN, 'nsis-sidebar.bmp');
  fs.writeFileSync(outPath, bmp);
  return { outPath, bytes: bmp.length };
}

/** 4.4 Windows NSIS Header & Uninstaller Header BMPs (150 x 57 px, 24-bit RGB, 4x supersampled) */
function generateNsisHeader(appIcon, mutedIcon, kind = 'install') {
  const W = 150;
  const H = 57;
  const S = 4;
  const isUn = kind === 'uninstall';
  const canvas = createCanvas(W * S, H * S);
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);

  // Pure white surface (zero visible seam against MUI2 white header)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Right-edge 4px accent bar
  ctx.fillStyle = isUn ? '#9ca3af' : '#f2581b';
  ctx.fillRect(W - 4, 0, 4, H);

  // Real icon (or desaturated real icon) + Wordmark lockup
  ctx.drawImage(isUn ? mutedIcon : appIcon, 16, 9, 39, 39);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#161618';
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.fillText('hsocial', 58, 28);

  ctx.fillStyle = isUn ? '#71717a' : '#d9480f';
  ctx.font = `600 9.5px ${FONT_MONO}`;
  ctx.fillText(isUn ? 'UNINSTALL' : VERSION, 58, 41.5);

  const bmp = canvasToBmp24(canvas, W, H, '#ffffff');
  const fileName = isUn ? 'nsis-uninstaller-header.bmp' : 'nsis-header.bmp';
  const outPath = path.join(OUT_WIN, fileName);
  fs.writeFileSync(outPath, bmp);
  return { outPath, bytes: bmp.length };
}

/** 4.5 Windows WiX MSI Dialog Image (493 x 312 px, 24-bit RGB, 3x supersampled) */
function generateWixDialog(appIcon) {
  const W = 493;
  const H = 312;
  const S = 3;
  const canvas = createCanvas(W * S, H * S);
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);

  // Pure white right content area
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Top 3px Fox Orange architectural accent across right area
  ctx.fillStyle = '#f2581b';
  ctx.fillRect(164, 0, W - 164, 3);

  // Left 164px Obsidian sidebar matching NSIS
  drawObsidianSidebarPanel(ctx, 164, H, appIcon, 'wix');

  const bmp = canvasToBmp24(canvas, W, H, '#ffffff');
  const outPath = path.join(OUT_WIN, 'wix-dialog.bmp');
  fs.writeFileSync(outPath, bmp);
  return { outPath, bytes: bmp.length };
}

/** 4.6 Windows WiX MSI Banner Image (493 x 58 px, 24-bit RGB, 3x supersampled) */
function generateWixBanner(appIcon) {
  const W = 493;
  const H = 58;
  const S = 3;
  const canvas = createCanvas(W * S, H * S);
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Top 2.5px Fox Orange bar + bottom hairline
  ctx.fillStyle = '#f2581b';
  ctx.fillRect(0, 0, W, 2.5);
  ctx.fillStyle = '#e4e4e7';
  ctx.fillRect(0, H - 1, W, 1);

  // Right-aligned hsocial brand cluster (leaves 0..335 completely clear for WiX title text)
  ctx.drawImage(appIcon, 356, 9, 40, 40);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#161618';
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.fillText('hsocial', 400, 29);

  ctx.fillStyle = '#71717a';
  ctx.font = `600 9.5px ${FONT_MONO}`;
  ctx.fillText(`${VERSION} MSI`, 400, 42);

  const bmp = canvasToBmp24(canvas, W, H, '#ffffff');
  const outPath = path.join(OUT_WIN, 'wix-banner.bmp');
  fs.writeFileSync(outPath, bmp);
  return { outPath, bytes: bmp.length };
}

/** 4.7 Windows Installer & Uninstaller Dedicated .ico Files */
function generateWindowsIcons(appIcon, mutedIcon) {
  const S = 512;

  // --- installer.ico: real app icon + crisp white-ringed Fox Orange install arrow badge ---
  const cInst = createCanvas(S, S);
  const ctxI = cInst.getContext('2d');
  ctxI.drawImage(appIcon, 0, 0, S - 24, S - 24);

  const bx = 374;
  const by = 374;
  const outerR = 112;
  const innerR = 90;

  // White separation ring + soft drop shadow
  ctxI.save();
  ctxI.shadowColor = 'rgba(0, 0, 0, 0.25)';
  ctxI.shadowBlur = 18;
  ctxI.shadowOffsetY = 6;
  ctxI.fillStyle = '#ffffff';
  ctxI.beginPath();
  ctxI.arc(bx, by, outerR, 0, Math.PI * 2);
  ctxI.fill();
  ctxI.restore();

  // Fox Orange badge fill
  const badgeGrad = ctxI.createLinearGradient(bx, by - innerR, bx, by + innerR);
  badgeGrad.addColorStop(0, '#ff6d2e');
  badgeGrad.addColorStop(1, '#dc480f');
  ctxI.fillStyle = badgeGrad;
  ctxI.beginPath();
  ctxI.arc(bx, by, innerR, 0, Math.PI * 2);
  ctxI.fill();

  // Crisp downward install arrow
  ctxI.strokeStyle = '#ffffff';
  ctxI.lineWidth = 20;
  ctxI.lineCap = 'round';
  ctxI.lineJoin = 'round';
  ctxI.beginPath();
  ctxI.moveTo(bx, by - 40);
  ctxI.lineTo(bx, by + 36);
  ctxI.moveTo(bx - 34, by + 8);
  ctxI.lineTo(bx, by + 42);
  ctxI.lineTo(bx + 34, by + 8);
  ctxI.stroke();

  const instIco = buildIcoFromCanvas(cInst);
  const instPath = path.join(OUT_WIN, 'installer.ico');
  fs.writeFileSync(instPath, instIco);

  // --- uninstaller.ico: desaturated real app icon + neutral minus badge ---
  const cUn = createCanvas(S, S);
  const ctxU = cUn.getContext('2d');
  ctxU.drawImage(mutedIcon, 0, 0, S - 24, S - 24);

  ctxU.save();
  ctxU.shadowColor = 'rgba(0, 0, 0, 0.22)';
  ctxU.shadowBlur = 16;
  ctxU.shadowOffsetY = 5;
  ctxU.fillStyle = '#ffffff';
  ctxU.beginPath();
  ctxU.arc(bx, by, outerR, 0, Math.PI * 2);
  ctxU.fill();
  ctxU.restore();

  ctxU.fillStyle = '#52525b';
  ctxU.beginPath();
  ctxU.arc(bx, by, innerR, 0, Math.PI * 2);
  ctxU.fill();

  ctxU.strokeStyle = '#ffffff';
  ctxU.lineWidth = 22;
  ctxU.lineCap = 'round';
  ctxU.beginPath();
  ctxU.moveTo(bx - 38, by);
  ctxU.lineTo(bx + 38, by);
  ctxU.stroke();

  const unIco = buildIcoFromCanvas(cUn);
  const unPath = path.join(OUT_WIN, 'uninstaller.ico');
  fs.writeFileSync(unPath, unIco);

  return {
    instPath,
    instBytes: instIco.length,
    unPath,
    unBytes: unIco.length,
  };
}

// ---------------------------------------------------------------------------
// 5. Run All Generators
// ---------------------------------------------------------------------------
async function main() {
  const appIcon = await loadImage(ICON_PATH);
  const mutedIcon = createDesaturatedIcon(appIcon);

  const macDmg = generateMacDmgBackground(appIcon);
  const macVol = generateMacVolumeIcon(appIcon);
  const nsisSide = generateNsisSidebar(appIcon);
  const nsisHead = generateNsisHeader(appIcon, mutedIcon, 'install');
  const nsisUnHead = generateNsisHeader(appIcon, mutedIcon, 'uninstall');
  const wixDlg = generateWixDialog(appIcon);
  const wixBan = generateWixBanner(appIcon);
  const winIcos = generateWindowsIcons(appIcon, mutedIcon);

  console.log(`Generated hsocial ${VERSION} installer assets:`);
  console.log(`  macOS DMG background:    ${path.relative(DESKTOP_DIR, macDmg.outPath)} (${macDmg.bytes} bytes, 1320x840 @144dpi)`);
  console.log(`  macOS volume icon:       ${path.relative(DESKTOP_DIR, macVol.outPath)} (${macVol.generated ? 'ok' : 'skipped on non-macOS'})`);
  console.log(`  Windows NSIS sidebar:    ${path.relative(DESKTOP_DIR, nsisSide.outPath)} (${nsisSide.bytes} bytes, 164x314 BMP)`);
  console.log(`  Windows NSIS header:     ${path.relative(DESKTOP_DIR, nsisHead.outPath)} (${nsisHead.bytes} bytes, 150x57 BMP)`);
  console.log(`  Windows NSIS un-header:  ${path.relative(DESKTOP_DIR, nsisUnHead.outPath)} (${nsisUnHead.bytes} bytes, 150x57 BMP)`);
  console.log(`  Windows WiX dialog:      ${path.relative(DESKTOP_DIR, wixDlg.outPath)} (${wixDlg.bytes} bytes, 493x312 BMP)`);
  console.log(`  Windows WiX banner:      ${path.relative(DESKTOP_DIR, wixBan.outPath)} (${wixBan.bytes} bytes, 493x58 BMP)`);
  console.log(`  Windows installer ICO:   ${path.relative(DESKTOP_DIR, winIcos.instPath)} (${winIcos.instBytes} bytes)`);
  console.log(`  Windows uninstaller ICO: ${path.relative(DESKTOP_DIR, winIcos.unPath)} (${winIcos.unBytes} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
