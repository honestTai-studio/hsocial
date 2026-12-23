// Vite plugin that serves and emits PDF.js runtime assets (`cmaps/`, `standard_fonts/`,
// and JS fallback decoders) unhashed under `assets/pdfjs/` so Chinese/CJK fonts and
// embedded JPEG2000/JBIG2 images render reliably in Vite dev, production, and Tauri webviews.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { Plugin } from 'vite'

export const PDFJS_DATA_DIR = 'assets/pdfjs/'

const FOLDERS: Array<{ from: string; to: string; keep: RegExp }> = [
  { from: 'cmaps', to: 'cmaps', keep: /\.bcmap$|^LICENSE$/ },
  { from: 'standard_fonts', to: 'standard_fonts', keep: /\.(?:pfb|ttf)$|^LICENSE/ },
  { from: 'wasm', to: '', keep: /_nowasm_fallback\.js$|^LICENSE_(?:JBIG2|OPENJPEG)$/ },
]

const MIME_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
}

function collectPdfjsAssets(rootDir: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const { from, to, keep } of FOLDERS) {
    const absDir = path.join(rootDir, from)
    if (!existsSync(absDir)) continue
    for (const fileName of readdirSync(absDir)) {
      if (!keep.test(fileName)) continue
      const key = to ? path.posix.join(to, fileName) : fileName
      map.set(key, path.join(absDir, fileName))
    }
  }
  return map
}

export function pdfjsDataPlugin(): Plugin {
  const req = createRequire(import.meta.url)
  const pdfjsRoot = path.dirname(req.resolve('pdfjs-dist/package.json'))
  const assets = collectPdfjsAssets(pdfjsRoot)

  return {
    name: 'hsocial-pdfjs-data',
    configureServer(server) {
      server.middlewares.use(`/${PDFJS_DATA_DIR}`, (reqObj, res, next) => {
        const cleanUrl = (reqObj.url ?? '').split('?')[0] ?? ''
        const key = decodeURIComponent(cleanUrl.replace(/^\/+/, ''))
        const filePath = assets.get(key)
        if (!filePath) return next()
        res.setHeader('Content-Type', MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream')
        res.end(readFileSync(filePath))
      })
    },
    generateBundle() {
      for (const [relName, absPath] of assets) {
        this.emitFile({
          type: 'asset',
          fileName: `${PDFJS_DATA_DIR}${relName}`,
          source: readFileSync(absPath),
        })
      }
    },
  }
}
