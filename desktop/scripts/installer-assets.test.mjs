import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TAURI_DIR = path.resolve(__dirname, '../src-tauri')
const tauriConf = JSON.parse(fs.readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))

function readPngInfo(filePath) {
  const buf = fs.readFileSync(filePath)
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be PNG`)
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  let dpi = null
  let offset = 8
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    if (type === 'pHYs' && len === 9) {
      const ppmX = buf.readUInt32BE(offset + 8)
      const unit = buf.readUInt8(offset + 16)
      if (unit === 1) dpi = Math.round(ppmX * 0.0254)
      break
    }
    offset += 12 + len
  }
  return { width, height, dpi }
}

function readBmpInfo(filePath) {
  const buf = fs.readFileSync(filePath)
  assert.equal(buf.subarray(0, 2).toString('ascii'), 'BM', `${filePath} must be BMP`)
  return {
    width: buf.readInt32LE(18),
    height: Math.abs(buf.readInt32LE(22)),
    bpp: buf.readUInt16LE(28),
    compression: buf.readUInt32LE(30),
  }
}

function readIcoInfo(filePath) {
  const buf = fs.readFileSync(filePath)
  assert.equal(buf.readUInt16LE(0), 0)
  assert.equal(buf.readUInt16LE(2), 1)
  const count = buf.readUInt16LE(4)
  const sizes = []
  for (let i = 0; i < count; i++) {
    const w = buf.readUInt8(6 + i * 16) || 256
    sizes.push(w)
  }
  return { count, sizes }
}

test('macOS DMG installer background and geometry match Retina 2x spec', () => {
  const dmg = tauriConf.bundle?.macOS?.dmg
  assert.ok(dmg, 'bundle.macOS.dmg must be configured')
  assert.equal(dmg.windowSize.width, 660)
  assert.equal(dmg.windowSize.height, 420)
  assert.deepEqual(dmg.appPosition, { x: 184, y: 198 })
  assert.deepEqual(dmg.applicationFolderPosition, { x: 476, y: 198 })

  const bgPath = path.join(TAURI_DIR, dmg.background)
  assert.ok(fs.existsSync(bgPath), `missing ${bgPath}`)
  const png = readPngInfo(bgPath)
  assert.equal(png.width, 1320)
  assert.equal(png.height, 840)
  assert.equal(png.dpi, 144)
})

test('Windows NSIS and WiX bitmaps and icons match exact 24-bit BMP / multi-res ICO specs', () => {
  const nsis = tauriConf.bundle?.windows?.nsis
  const wix = tauriConf.bundle?.windows?.wix
  assert.ok(nsis, 'bundle.windows.nsis must be configured')
  assert.ok(wix, 'bundle.windows.wix must be configured')

  const expectedBmps = [
    [nsis.sidebarImage, 164, 314],
    [nsis.headerImage, 150, 57],
    [nsis.uninstallerHeaderImage, 150, 57],
    [wix.dialogImagePath, 493, 312],
    [wix.bannerPath, 493, 58],
  ]
  for (const [rel, w, h] of expectedBmps) {
    const full = path.join(TAURI_DIR, rel)
    assert.ok(fs.existsSync(full), `missing ${full}`)
    const bmp = readBmpInfo(full)
    assert.deepEqual(bmp, { width: w, height: h, bpp: 24, compression: 0 }, `${rel} BMP spec mismatch`)
  }

  for (const rel of [nsis.installerIcon, nsis.uninstallerIcon]) {
    const full = path.join(TAURI_DIR, rel)
    assert.ok(fs.existsSync(full), `missing ${full}`)
    const ico = readIcoInfo(full)
    assert.ok(ico.sizes.includes(16) && ico.sizes.includes(32) && ico.sizes.includes(256), `${rel} missing standard sizes`)
  }
})

test('Windows NSIS hooks and bilingual language files are clean UTF-8 without BOM and have complete LangStrings', () => {
  const nsis = tauriConf.bundle?.windows?.nsis
  assert.deepEqual(nsis.languages, ['English', 'SimpChinese'])
  assert.equal(nsis.displayLanguageSelector, false)

  const hooksPath = path.join(TAURI_DIR, nsis.installerHooks)
  const hooksRaw = fs.readFileSync(hooksPath)
  assert.notEqual(hooksRaw.subarray(0, 3).toString('hex'), 'efbbbf', 'hooks.nsh must not carry a leading BOM')

  const requiredKeys = [
    'hsocialWelcomeTitle',
    'hsocialWelcomeText',
    'hsocialFinishTitle',
    'hsocialFinishText',
    'hsocialFinishRun',
    'createDesktop',
    'deleteAppData',
    'appRunning',
    'uninstallApp',
  ]
  for (const lang of ['English', 'SimpChinese']) {
    const rel = nsis.customLanguageFiles?.[lang]
    assert.ok(rel, `missing customLanguageFiles.${lang}`)
    const full = path.join(TAURI_DIR, rel)
    const raw = fs.readFileSync(full)
    // Tauri bundler prepends its own UTF-8 BOM when emitting custom language files;
    // a source BOM produces a double BOM (`Invalid command: "\uFEFF;"`) in makensis.
    assert.notEqual(raw.subarray(0, 3).toString('hex'), 'efbbbf', `${rel} must not carry a leading BOM`)
    const text = raw.toString('utf8')
    for (const key of requiredKeys) {
      assert.match(text, new RegExp(`LangString\\s+${key}\\b`), `${rel} missing LangString ${key}`)
    }
  }
})
