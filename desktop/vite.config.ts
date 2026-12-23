import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { pdfjsDataPlugin } from './tools/pdfjs-data'

const bridgePort = Number(process.env.HSOCIAL_BRIDGE_PORT || 18621)

export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss(), pdfjsDataPlugin()],
  server: {
    host: '127.0.0.1',
    port: 18620,
    strictPort: true,
    // Editing a test, building the native app or packaging a node must not
    // reload the conversation that started the job.
    watch: {
      ignored: [
        '**/src-tauri/**', '**/dist-linux/**', '**/native/**', '**/scripts/**',
        '**/*.command', '**/*.md', '**/bridge/!(artifact-paths.mjs)',
      ],
    },
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${bridgePort}`,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    minify: 'esbuild',
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/')
          if (
            normalized.includes('/node_modules/pdfjs-dist/') ||
            normalized.includes('/node_modules/docx-preview/') ||
            normalized.includes('/node_modules/jszip/')
          ) {
            return 'vendor-viewers'
          }
          if (
            normalized.includes('/node_modules/') ||
            normalized.includes('commonjsHelpers') ||
            normalized.startsWith('\0vite/')
          ) {
            return 'vendor'
          }
          return undefined
        },
      },
    },
  },
})
