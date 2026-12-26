import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';

import express from 'express';

import { createPrecompressedAssets } from '../static-assets.service.js';

test('hashed asset variants negotiate encoding, cache validation, ranges and missing representations', async context => {
  const dist = await mkdtemp(path.join(tmpdir(), 'mintcli-static-'));
  context.after(() => rm(dist, { recursive: true, force: true }));
  const asset = '/assets/index-AB_cd-13.js';
  const original = Buffer.from('const value = 42;\n'.repeat(500));
  const gzip = gzipSync(original);
  const br = brotliCompressSync(original);
  for (const [folder, data] of [['', original], ['.encoded/br', br], ['.encoded/gzip', gzip]] as const) {
    await mkdir(path.join(dist, folder, 'assets'), { recursive: true });
    await writeFile(path.join(dist, folder, asset), data);
  }
  await writeFile(path.join(dist, 'assets', 'small-12345678.css'), 'body{}');
  await writeFile(path.join(dist, 'index.html'), 'html');
  const app = express();
  app.use(createPrecompressedAssets(dist));
  app.use(express.static(dist, { dotfiles: 'ignore' }));
  const server = app.listen(0, '127.0.0.1');
  context.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function get(url: string, encoding: string, extra = {}, method = 'GET') {
    const req = request(base + url, { method, headers: { 'Accept-Encoding': encoding, ...extra } });
    req.end();
    const [response] = await once(req, 'response');
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
  }

  const identity = await get(asset, 'identity');
  assert.deepEqual(identity.body, original);
  assert.equal(identity.headers.vary, 'Accept-Encoding');
  assert.equal(identity.headers['content-encoding'], undefined);
  const result = await get(asset + '?v=3', 'gzip;q=0.4, br');
  assert.deepEqual(result.body, br);
  assert.equal(result.headers['content-encoding'], 'br');
  assert.match(result.headers['content-type'], /javascript/);
  assert.match(result.headers['cache-control'], /max-age=31536000, immutable/);
  assert.notEqual(result.headers.etag, identity.headers.etag);
  assert.equal((await get(asset, 'br', { 'If-None-Match': result.headers.etag })).status, 304);
  assert.deepEqual((await get(asset, 'br;q=0,gzip')).body, gzip);
  const head = await get(asset, 'br', {}, 'HEAD');
  assert.equal(head.headers['content-length'], String(br.length));
  assert.equal(head.body.length, 0);
  const range = await get(asset, 'gzip', { Range: 'bytes=0-4' });
  assert.equal(range.status, 206);
  assert.deepEqual(range.body, original.subarray(0, 5));
  const small = await get('/assets/small-12345678.css', 'gzip,br');
  assert.equal(small.body.toString(), 'body{}');
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal((await get('/assets/small-12345678.css', 'br,identity;q=0')).status, 406);
  assert.equal((await get('/index.html', 'gzip,br')).headers.vary, undefined);
  assert.equal((await get('/.encoded/br' + asset, 'br')).status, 404);
  assert.equal((await get('/assets/unknown-12345678.js', 'br')).status, 404);
});
