import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

/** Used by vite.config.js to compress immutable client bundles once, outside the request path. */
export function precompressedAssets() {
  return {
    name: 'mintcli:precompressed-assets',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const [file, output] of Object.entries(bundle)) {
          if (!/^assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/.test(file)) continue
          const bytes = Buffer.from(output.type === 'chunk' ? output.code : output.source)
          if (bytes.length < 4096) continue

          // Preserve the original filename and MIME type in each private representation tree.
          const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
          const gzip = gzipSync(bytes)
          if (Math.max(br.length, gzip.length) >= bytes.length) continue
          this.emitFile({ type: 'asset', fileName: `.encoded/br/${file}`, source: br })
          this.emitFile({ type: 'asset', fileName: `.encoded/gzip/${file}`, source: gzip })
        }
      },
    },
  }
}
