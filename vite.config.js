import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import express from 'express'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { languageFiles } from './scripts/vite-language-files.mjs'
import { precompressedAssets } from './scripts/vite-precompressed-assets.mjs'
import { getConnectableHost, normalizeLoopbackHost } from './shared/networkHosts.js'

// The client shows the installed package version so it can be compared against the
// version the server process is actually running. Reading package.json here and
// injecting it keeps the frontend free of imports that reach outside src/.
const pkg = createRequire(import.meta.url)('./package.json')

const vendorPackages = {
  'react-vendor': ['react', 'react-dom', 'react-router', 'react-router-dom'],
  'vendor-xterm': ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-clipboard', '@xterm/addon-webgl'],
  'vendor-markdown': ['react-markdown', 'remark-gfm', 'remark-math', 'remark-breaks', 'rehype-katex', 'katex'],
  'vendor-syntax': ['react-syntax-highlighter'],
  'vendor-icons': ['lucide-react'],
}

const chunksByPackage = new Map(Object.entries(vendorPackages)
  .flatMap(([chunk, packages]) => packages.map(name => [name, chunk])))

function vendorChunk(id) {
  // Vite normalizes separators. The last package wins for nested and pnpm installs.
  const marker = '/node_modules/'
  const start = id.lastIndexOf(marker)
  if (start < 0) return
  const parts = id.slice(start + marker.length).split('/', 2)
  const name = parts[0].startsWith('@') ? parts.join('/') : parts[0]
  return chunksByPackage.get(name)
}

// Rollup otherwise pulls transitive helpers into vendor chunks, which makes the login
// screen wait for Markdown and highlighting. Rolldown has its own chunking implementation.
const explicitVendorChunks = {
  name: 'mintcli:explicit-vendor-chunks',
  apply: 'build',
  outputOptions(options) {
    if (!this.meta.rolldownVersion) return { ...options, onlyExplicitManualChunks: true }
  },
}

function buildCommit(override) {
  if (/^[a-f0-9]{40}$/i.test(override)) return override.toLowerCase()
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

/** `npm run preview` serves dist/ only, and the icons, the manifest and the themes are in public/. */
const previewPublicFiles = {
  name: 'mintcli:preview-public-files',
  configurePreviewServer(server) {
    server.middlewares.use(express.static(fileURLToPath(new URL('./public', import.meta.url))))
  },
}

export default defineConfig(({ mode }) => {
  // Load env file based on `mode` in the current working directory.
  const env = loadEnv(mode, process.cwd(), '')

  const configuredHost = env.HOST || '0.0.0.0'
  // if the host is not a loopback address, it should be used directly. 
  // This allows the vite server to EXPOSE all interfaces when the host 
  // is set to '0.0.0.0' or '::', while still using 'localhost' for browser 
  // URLs and proxy targets.
  const host = normalizeLoopbackHost(configuredHost)
  
  const proxyHost = getConnectableHost(configuredHost)
  // TODO: Remove support for legacy PORT variables in all locations in a future major release, leaving only SERVER_PORT.
  const serverPort = env.SERVER_PORT || env.PORT || 3001

  return {
    plugins: [react(), languageFiles(), precompressedAssets(), explicitVendorChunks, previewPublicFiles],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __APP_COMMIT__: JSON.stringify(buildCommit(env.MINTCLI_BUILD_COMMIT))
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    server: {
      host,
      port: parseInt(env.VITE_PORT) || 5173,
      proxy: {
        '/api': `http://${proxyHost}:${serverPort}`,
        '/ws': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/shell': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/plugin-ws': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        }
      }
    },
    experimental: {
      // Files that load later are addressed from the file that asks for them. A proxy that serves the app
      // below another path rewrites the addresses in index.html, but none inside the scripts and styles.
      renderBuiltUrl: (file, { hostType }) => (hostType === 'html' ? undefined : { relative: true }),
    },
    build: {
      outDir: 'dist',
      // The server hands out public/ itself, before dist/, so a copy in dist would never be read.
      copyPublicDir: false,
      // Avoid gzip-size reporting allocations on the small self-hosted VPS.
      reportCompressedSize: false,
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          manualChunks: vendorChunk,
        }
      }
    }
  }
})
