import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import express, { type RequestHandler } from 'express';

import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import type { FileTreeServices } from '@/shared/types.js';

function createFakeServices(overrides: Partial<FileTreeServices> = {}): FileTreeServices {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree service call');
  };

  return {
    browseWorkspace: unexpectedOperation,
    createWorkspaceFolder: unexpectedOperation,
    readTextFile: unexpectedOperation,
    openFile: unexpectedOperation,
    saveTextFile: unexpectedOperation,
    listProjectFiles: unexpectedOperation,
    findProjectFiles: unexpectedOperation,
    createEntry: unexpectedOperation,
    renameEntry: unexpectedOperation,
    deleteEntry: unexpectedOperation,
    storeUploadedFiles: unexpectedOperation,
    ...overrides,
  };
}

const passUploadRequest: RequestHandler = (_request, _response, next) => next();

async function withFileTreeServer(
  services: FileTreeServices,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/file-tree', createFileTreeRouter(
    services,
    passUploadRequest,
    { maximumFileSizeMegabytes: 200, maximumFileCount: 20 },
    { error: () => undefined },
  ));

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('project files route uses the File Tree API namespace and forwards the project id', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: false }]]);
});

test('project files route requests gitignore filtering when explicitly enabled', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/file-tree/projects/project-1/files?respectGitignore=true`,
    );

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: true }]]);
});

test('create route parses the transport payload before invoking the service', async () => {
  const inputs: Parameters<FileTreeServices['createEntry']>[0][] = [];
  const services = createFakeServices({
    createEntry: async (input) => {
      inputs.push(input);
      return {
        success: true,
        path: '/workspace/project/src/example.ts',
        name: input.name,
        type: input.type,
        message: 'File created successfully',
      };
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/workspace/project/src',
        type: 'file',
        name: 'example.ts',
      }),
    });

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [{
    projectId: 'project-1',
    parentPath: '/workspace/project/src',
    type: 'file',
    name: 'example.ts',
  }]);
});

test('create route rejects invalid entry types without calling the service', async () => {
  let createCalled = false;
  const services = createFakeServices({
    createEntry: async () => {
      createCalled = true;
      throw new Error('createEntry should not run for invalid input');
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'link', name: 'example' }),
    });
    const payload = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(payload.error, 'Type must be "file" or "directory"');
  });

  assert.equal(createCalled, false);
});

test('files/content forces attachment, nosniff, and sandbox CSP on HTML and SVG content', async () => {
  const services = createFakeServices({
    openFile: async (_projectId, requestedPath) => ({
      contentType: requestedPath.endsWith('.svg') ? 'image/svg+xml' : 'text/html',
      stream: Readable.from(['<script>alert(1)</script>']),
    }),
  });

  await withFileTreeServer(services, async (baseUrl) => {
    for (const target of ['index.html', 'diagram.svg']) {
      const response = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(target)}`,
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.match(response.headers.get('content-security-policy') || '', /sandbox/);
      assert.match(response.headers.get('content-disposition') || '', /^attachment;/);
      assert.equal(await response.text(), '<script>alert(1)</script>');
    }
  });
});

test('files/content releases the opened file when the client disconnected while it was opening', async () => {
  const loggedErrors: unknown[] = [];
  const stream = Readable.from(['payload']);
  let releaseOpen: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => { releaseOpen = resolve; });
  let openStarted: () => void = () => undefined;
  const openStartedPromise = new Promise<void>((resolve) => { openStarted = resolve; });
  const services = createFakeServices({
    openFile: async () => {
      openStarted();
      await opened;
      return { contentType: 'text/plain', stream };
    },
  });

  const app = express();
  app.use('/api/file-tree', createFileTreeRouter(
    services,
    passUploadRequest,
    { maximumFileSizeMegabytes: 200, maximumFileCount: 20 },
    { error: (...args: unknown[]) => { loggedErrors.push(args); } },
  ));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/api/file-tree/projects/p/files/content?path=a.txt`, {
      signal: controller.signal,
    }).catch(() => undefined);
    await openStartedPromise;
    controller.abort();
    await pending;
    // Give the server a moment to observe the closed socket before the open resolves.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseOpen();
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(stream.destroyed, true, 'the opened file stream must be released');
    assert.deepEqual(loggedErrors, [], 'an aborted download is not a server error');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('files/content with resolveContentFile supports Range 206, HEAD, ETag 304, and UTF-8 download=1', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'file-tree-range-'));
  const videoPath = path.join(dir, '演示视频.mp4');
  const payload = Buffer.alloc(64 * 1024, 0x41);
  payload.write('FTYP_HEAD', 0, 'ascii');
  payload.write('MOOV_TAIL', payload.length - 9, 'ascii');
  await writeFile(videoPath, payload);
  const stats = await stat(videoPath);

  const services = createFakeServices({
    resolveContentFile: async () => ({
      contentType: 'video/mp4',
      filePath: videoPath,
      size: stats.size,
      mtimeMs: stats.mtime.getTime(),
    }),
  });

  try {
    await withFileTreeServer(services, async (baseUrl) => {
      const url = `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent('演示视频.mp4')}`;

      const head = await fetch(url, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('accept-ranges'), 'bytes');
      assert.equal(head.headers.get('content-length'), String(payload.length));
      assert.equal(head.headers.get('content-type'), 'video/mp4');
      assert.equal(head.headers.get('cache-control'), 'private, no-cache');
      const etag = head.headers.get('etag');
      assert.ok(etag);

      const ranged = await fetch(url, { headers: { Range: 'bytes=0-15' } });
      assert.equal(ranged.status, 206);
      assert.equal(ranged.headers.get('content-range'), `bytes 0-15/${payload.length}`);
      assert.equal((await ranged.arrayBuffer()).byteLength, 16);

      // Real browsers send Cache-Control: max-age=0 on ETag revalidation
      // (undici fetch injects Cache-Control: no-cache when If-None-Match is set manually).
      const notModified = await fetch(url, {
        headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' },
      });
      assert.equal(notModified.status, 304);

      const download = await fetch(`${url}&download=1`);
      assert.equal(download.status, 200);
      const disposition = download.headers.get('content-disposition') || '';
      assert.match(disposition, /^attachment;/);
      assert.match(disposition, /filename\*=UTF-8''%E6%BC%94%E7%A4%BA%E8%A7%86%E9%A2%91\.mp4/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('files/content preview=1 generates a compact cached WebP preview with 304 revalidation for large PNGs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'file-tree-preview-'));
  const imagePath = path.join(dir, 'large.png');
  // Build a deterministic >200KB noisy PNG via sharp so preview compression is exercised end-to-end.
  const sharpMod = await import('sharp');
  const sharp = (sharpMod.default ?? sharpMod) as unknown as (input: Buffer, opts?: unknown) => {
    png(opts?: unknown): { toFile(filePath: string): Promise<void> };
  };
  const width = 1600;
  const height = 1000;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 3) {
    raw[i] = (i * 31) & 0xff;
    raw[i + 1] = ((i >> 3) * 17) & 0xff;
    raw[i + 2] = ((i >> 5) * 13) & 0xff;
  }
  await sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toFile(imagePath);
  const stats = await stat(imagePath);
  assert.ok(stats.size > 200 * 1024);

  const services = createFakeServices({
    resolveContentFile: async () => ({
      contentType: 'image/png',
      filePath: imagePath,
      size: stats.size,
      mtimeMs: stats.mtime.getTime(),
    }),
  });

  try {
    await withFileTreeServer(services, async (baseUrl) => {
      const previewUrl = `${baseUrl}/api/file-tree/projects/project-1/files/content?path=large.png&preview=1&w=640`;
      const first = await fetch(previewUrl);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('content-type'), 'image/webp');
      const etag = first.headers.get('etag');
      assert.ok(etag);
      const bytes = await first.arrayBuffer();
      assert.ok(bytes.byteLength > 0 && bytes.byteLength < stats.size * 0.5);

      const second = await fetch(previewUrl, { headers: { 'If-None-Match': etag } });
      assert.equal(second.status, 304);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the files route accepts one folder or a bounded name query and rejects ambiguous options', async () => {
  const calls: unknown[] = [];
  const services = createFakeServices({
    listProjectFiles: async (id, opts) => { calls.push([id, opts]); return []; },
    findProjectFiles: async (id, { signal, ...opts }) => {
      assert.equal(signal.aborted, false);
      calls.push([id, opts]);
      return { nodes: [], truncated: true };
    },
  });
  await withFileTreeServer(services, async base => {
    const url = base + '/api/file-tree/projects/p/files?respectGitignore=true&';
    assert.equal((await fetch(url + 'directory=src%2F%E8%AF%AD%E8%A8%80')).status, 200);
    const result = await fetch(url + 'namesOnly=true&match=app.ts');
    assert.equal(result.headers.get('x-file-tree-truncated'), 'true');
    assert.deepEqual(await result.json(), []);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    for (const bad of ['directory=', 'directory=x&directory=y', 'directory=x&namesOnly=true',
      'match=x&directory=.', 'namesOnly=unknown', 'match=', 'match=%00', 'match=a&match=b', 'directory=%00']) {
      assert.equal((await fetch(url + bad)).status, 400, bad);
    }
  });
  assert.deepEqual(calls, [
    ['p', { respectGitignore: true, directory: 'src/语言' }],
    ['p', { respectGitignore: true, query: 'app.ts', namesOnly: true }],
  ]);
});
