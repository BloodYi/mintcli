import path from 'node:path';

import express from 'express';
import type { RequestHandler } from 'express';

/** Used by the server before dist/ to serve Vite's precompressed scripts and styles when available. */
export function createPrecompressedAssets(dist: string): RequestHandler {
  const variants = new Map(['br', 'gzip'].map(encoding => [
    encoding,
    express.static(path.join(dist, '.encoded', encoding), {
      index: false,
      redirect: false,
      acceptRanges: false,
      immutable: true,
      maxAge: '1y',
      // Set the encoding only after express.static has found this representation.
      setHeaders: response => response.setHeader('Content-Encoding', encoding),
    }),
  ]));

  return (request, response, next) => {
    if ((request.method !== 'GET' && request.method !== 'HEAD')
      || !/^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/.test(request.path)) {
      next();
      return;
    }
    response.vary('Accept-Encoding');
    // Keep byte ranges relative to the original file when identity is acceptable.
    if (!request.headers['accept-encoding'] || (request.headers.range && request.acceptsEncodings('identity'))) {
      next();
      return;
    }

    // Small chunks and files from a previous deployment may only exist in the original dist/.
    const available = new Set([...variants.keys(), 'identity']);
    function tryNext(error?: unknown) {
      if (error) return next(error);
      const encoding = request.acceptsEncodings([...available]);
      if (!encoding) {
        response.sendStatus(406);
        return;
      }
      const serve = variants.get(encoding);
      if (!serve) return next();
      available.delete(encoding);
      serve(request, response, tryNext);
    }
    tryNext();
  };
}
