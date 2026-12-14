import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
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
    resolveContentFile: unexpectedOperation,
    openFile: unexpectedOperation,
    saveTextFile: unexpectedOperation,
    listProjectFiles: unexpectedOperation,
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

test('video seeks read only the requested bytes from the authorized target', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'video-range-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'authorized.mp4');
  await writeFile(filePath, '0123456789');
  const services = createFakeServices({
    resolveContentFile: async (project, requested) => {
      assert.equal(project, 'p');
      assert.equal(requested, 'clip.mp4');
      return { filePath, contentType: 'video/mp4' };
    },
  });
  await withFileTreeServer(services, async base => {
    const url = `${base}/api/file-tree/projects/p/files/content?path=clip.mp4`;
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    const part = await fetch(url, { headers: { Range: 'bytes=3-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 3-5/10');
    assert.equal(await part.text(), '345');
    const invalid = await fetch(url, { headers: { Range: 'bytes=12-' } });
    assert.equal(invalid.status, 416);
  });
});
