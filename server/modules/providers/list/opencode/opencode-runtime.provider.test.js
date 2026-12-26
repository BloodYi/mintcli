import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  opencodeRuntime,
  resolveOpenCodePermissionOptions,
} from './opencode-runtime.provider.js';
import { OpenCodeSessionsProvider } from './opencode-sessions.provider.js';

const sessionsProvider = new OpenCodeSessionsProvider();
const runtimeContext = {
  resolveProviderSessionId: (sessionId) => sessionId || null,
  resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
  isProviderInstalled: async () => true,
};

const findEnvKey = (name) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

async function createFakeOpenCodeServerExecutable(binDir) {
  const scriptPath = path.join(binDir, 'opencode.js');
  await writeFile(scriptPath, `
const http = require('node:http');
const fs = require('node:fs');

const capturePath = process.env.OPENCODE_ARGS_CAPTURE;
const holdForSteer = process.env.OPENCODE_HOLD_FOR_STEER === '1';
const state = {
  args: process.argv.slice(2),
  permissionEnv: process.env.OPENCODE_PERMISSION ?? null,
  sessionsCreated: [],
  prompts: [],
  aborts: [],
};

const persistState = () => {
  if (capturePath) {
    fs.writeFileSync(capturePath, JSON.stringify(state));
  }
};
persistState();

let sseRes = null;
const sendSse = (payload) => {
  if (!sseRes || sseRes.writableEnded) return;
  sseRes.write('data: ' + JSON.stringify(payload) + '\\n\\n');
};

const readJsonBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch { resolve({}); }
  });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/event') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseRes = res;
    sendSse({ type: 'server.connected', properties: {} });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/session') {
    const body = await readJsonBody(req);
    state.sessionsCreated.push({ directory: url.searchParams.get('directory'), body });
    persistState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'open-live-1' }));
    return;
  }

  const promptMatch = url.pathname.match(/^\\/session\\/([^/]+)\\/prompt_async$/);
  if (req.method === 'POST' && promptMatch) {
    const sid = decodeURIComponent(promptMatch[1]);
    const body = await readJsonBody(req);
    state.prompts.push({ sessionId: sid, directory: url.searchParams.get('directory'), body });
    persistState();
    res.writeHead(204);
    res.end();

    const promptIndex = state.prompts.length;
    setTimeout(() => {
      if (holdForSteer && promptIndex === 1) {
        sendSse({ type: 'session.status', properties: { sessionID: sid, status: { type: 'busy' } } });
        sendSse({
          type: 'message.updated',
          properties: { sessionID: sid, info: { id: 'msg-asst-1', role: 'assistant', sessionID: sid } },
        });
        sendSse({
          type: 'message.part.updated',
          properties: {
            sessionID: sid,
            part: {
              id: 'prt-tool-1',
              sessionID: sid,
              messageID: 'msg-asst-1',
              type: 'tool',
              callID: 'call-1',
              tool: 'bash',
              state: { status: 'running', input: { command: 'npm test' } },
            },
            time: Date.now(),
          },
        });
        return;
      }

      const text = holdForSteer
        ? 'steered reply: ' + (body.parts?.[0]?.text || '')
        : 'assistant response';
      sendSse({
        type: 'message.updated',
        properties: { sessionID: sid, info: { id: 'msg-asst-' + promptIndex, role: 'assistant', sessionID: sid } },
      });
      sendSse({
        type: 'message.part.updated',
        properties: {
          sessionID: sid,
          part: {
            id: 'prt-text-' + promptIndex,
            sessionID: sid,
            messageID: 'msg-asst-' + promptIndex,
            type: 'text',
            text,
          },
          time: Date.now(),
        },
      });
      sendSse({
        type: 'message.part.updated',
        properties: {
          sessionID: sid,
          part: {
            id: 'prt-finish-' + promptIndex,
            sessionID: sid,
            messageID: 'msg-asst-' + promptIndex,
            type: 'step-finish',
            reason: 'stop',
          },
          time: Date.now(),
        },
      });
      sendSse({ type: 'session.idle', properties: { sessionID: sid } });
    }, 10);
    return;
  }

  const abortMatch = url.pathname.match(/^\\/session\\/([^/]+)\\/abort$/);
  if (req.method === 'POST' && abortMatch) {
    state.aborts.push(decodeURIComponent(abortMatch[1]));
    persistState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('true');
    return;
  }

  res.writeHead(404);
  res.end();
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  console.log('opencode server listening on http://127.0.0.1:' + port);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`, 'utf8');

  if (process.platform === 'win32') {
    const commandPath = path.join(binDir, 'opencode.cmd');
    await writeFile(commandPath, '@echo off\r\nnode "%~dp0opencode.js" %*\r\n', 'utf8');
    return;
  }

  const commandPath = path.join(binDir, 'opencode');
  await writeFile(commandPath, '#!/bin/sh\nexec node "$(dirname "$0")/opencode.js" "$@"\n', 'utf8');
  await chmod(commandPath, 0o755);
}

test('spawnOpenCode emits session_created before normalized live messages for new sessions', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-cli-live-'));
  const argsCapturePath = path.join(tempRoot, 'opencode-args.json');
  const pathKey = findEnvKey('PATH');
  const pathExtKey = findEnvKey('PATHEXT');
  const previousPath = process.env[pathKey];
  const previousPathExt = process.env[pathExtKey];
  const previousArgsCapture = process.env.OPENCODE_ARGS_CAPTURE;
  const messages = [];
  const writer = {
    userId: null,
    sessionId: null,
    send(message) {
      messages.push(message);
    },
    setSessionId(sessionId) {
      this.sessionId = sessionId;
    },
  };

  try {
    await createFakeOpenCodeServerExecutable(tempRoot);
    process.env[pathKey] = `${tempRoot}${path.delimiter}${previousPath || ''}`;
    process.env.OPENCODE_ARGS_CAPTURE = argsCapturePath;
    if (process.platform === 'win32') {
      process.env[pathExtKey] = previousPathExt?.toUpperCase().includes('.CMD')
        ? previousPathExt
        : `.COM;.EXE;.BAT;.CMD${previousPathExt ? `;${previousPathExt}` : ''}`;
    }

    await opencodeRuntime.run(
      'Hi',
      { cwd: tempRoot, model: 'github-copilot/gpt-5.6-terra' },
      writer,
      runtimeContext,
    );

    const sessionCreatedIndex = messages.findIndex((message) => message.kind === 'session_created');
    const assistantTextIndex = messages.findIndex((message) =>
      message.kind === 'text' && message.content === 'assistant response',
    );
    const streamEnd = messages.find((message) => message.kind === 'stream_end');
    const complete = messages.find((message) => message.kind === 'complete');

    assert.notEqual(sessionCreatedIndex, -1);
    assert.notEqual(assistantTextIndex, -1);
    assert.ok(sessionCreatedIndex < assistantTextIndex);
    assert.equal(messages[sessionCreatedIndex].newSessionId, 'open-live-1');
    assert.equal(writer.sessionId, 'open-live-1');
    assert.equal(streamEnd?.sessionId, 'open-live-1');
    assert.equal(complete?.sessionId, 'open-live-1');
    assert.equal(messages.some((message) => message.kind === 'error'), false);

    const capture = JSON.parse(await readFile(argsCapturePath, 'utf8'));
    assert.deepEqual(capture.args.slice(0, 5), ['serve', '--port', '0', '--hostname', '127.0.0.1']);
    assert.equal(capture.permissionEnv, null);
    assert.equal(capture.sessionsCreated[0].directory, tempRoot);
    assert.deepEqual(capture.prompts[0].body.model, { providerID: 'github-copilot', modelID: 'gpt-5.6-terra' });
    assert.equal(capture.prompts[0].body.parts[0].text, 'Hi');

    const attachmentOnlyCapturePath = path.join(tempRoot, 'opencode-attachment-only.json');
    process.env.OPENCODE_ARGS_CAPTURE = attachmentOnlyCapturePath;
    await opencodeRuntime.run(
      '',
      {
        cwd: tempRoot,
        files: [{
          path: path.join(tempRoot, 'brief.pdf'),
          name: 'brief.pdf',
          mimeType: 'application/pdf',
        }],
      },
      writer,
      runtimeContext,
    );
    const attachmentOnlyCapture = JSON.parse(await readFile(attachmentOnlyCapturePath, 'utf8'));
    const attachmentPrompt = attachmentOnlyCapture.prompts[0].body.parts[0].text;
    assert.match(attachmentPrompt, /<files_input>/);
    assert.match(attachmentPrompt, /brief\.pdf/);
  } finally {
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    if (previousPathExt === undefined) delete process.env[pathExtKey];
    else process.env[pathExtKey] = previousPathExt;
    if (previousArgsCapture === undefined) delete process.env.OPENCODE_ARGS_CAPTURE;
    else process.env.OPENCODE_ARGS_CAPTURE = previousArgsCapture;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('resolveOpenCodePermissionOptions maps UI permission modes onto OpenCode controls', () => {
  assert.deepEqual(resolveOpenCodePermissionOptions('plan'), {
    args: ['--agent', 'plan'],
    env: {},
  });
  assert.deepEqual(resolveOpenCodePermissionOptions('bypassPermissions'), {
    args: ['--auto'],
    env: {},
  });
  assert.deepEqual(resolveOpenCodePermissionOptions('acceptEdits'), {
    args: [],
    env: { OPENCODE_PERMISSION: '{"edit":"allow"}' },
  });
  assert.deepEqual(resolveOpenCodePermissionOptions('default'), { args: [], env: {} });
  assert.deepEqual(resolveOpenCodePermissionOptions(undefined), { args: [], env: {} });
});

test('spawnOpenCode applies permission modes to serve env and prompt agent', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-cli-perms-'));
  const pathKey = findEnvKey('PATH');
  const pathExtKey = findEnvKey('PATHEXT');
  const previousPath = process.env[pathKey];
  const previousPathExt = process.env[pathExtKey];
  const previousArgsCapture = process.env.OPENCODE_ARGS_CAPTURE;
  const writer = {
    userId: null,
    sessionId: null,
    send() {},
    setSessionId(sessionId) {
      this.sessionId = sessionId;
    },
  };

  try {
    await createFakeOpenCodeServerExecutable(tempRoot);
    process.env[pathKey] = `${tempRoot}${path.delimiter}${previousPath || ''}`;
    if (process.platform === 'win32') {
      process.env[pathExtKey] = previousPathExt?.toUpperCase().includes('.CMD')
        ? previousPathExt
        : `.COM;.EXE;.BAT;.CMD${previousPathExt ? `;${previousPathExt}` : ''}`;
    }

    const scenarios = [
      { permissionMode: 'plan', expectAgent: 'plan', expectPermissionEnv: null },
      { permissionMode: 'bypassPermissions', expectAgent: undefined, expectPermissionEnv: '{"*":"allow"}' },
      { permissionMode: 'acceptEdits', expectAgent: undefined, expectPermissionEnv: '{"edit":"allow"}' },
    ];

    for (const scenario of scenarios) {
      const argsCapturePath = path.join(tempRoot, `opencode-args-${scenario.permissionMode}.json`);
      process.env.OPENCODE_ARGS_CAPTURE = argsCapturePath;

      await opencodeRuntime.run(
        'Hi',
        { cwd: tempRoot, permissionMode: scenario.permissionMode },
        writer,
        runtimeContext,
      );

      const capture = JSON.parse(await readFile(argsCapturePath, 'utf8'));
      assert.equal(capture.prompts[0].body.agent, scenario.expectAgent);
      assert.equal(capture.permissionEnv, scenario.expectPermissionEnv);
    }
  } finally {
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    if (previousPathExt === undefined) delete process.env[pathExtKey];
    else process.env[pathExtKey] = previousPathExt;
    if (previousArgsCapture === undefined) delete process.env.OPENCODE_ARGS_CAPTURE;
    else process.env.OPENCODE_ARGS_CAPTURE = previousArgsCapture;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('opencodeRuntime.injectMessage steers an active session via prompt_async without aborting it', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-cli-steer-'));
  const argsCapturePath = path.join(tempRoot, 'opencode-steer.json');
  const pathKey = findEnvKey('PATH');
  const previousPath = process.env[pathKey];
  const previousArgsCapture = process.env.OPENCODE_ARGS_CAPTURE;
  const previousHold = process.env.OPENCODE_HOLD_FOR_STEER;
  const messages = [];
  let toolObserved;
  const toolSeen = new Promise((resolve) => { toolObserved = resolve; });
  const writer = {
    userId: null,
    sessionId: null,
    send(message) {
      messages.push(message);
      if (message.kind === 'tool_use') {
        toolObserved?.();
      }
    },
    setSessionId(sessionId) {
      this.sessionId = sessionId;
    },
  };

  try {
    await createFakeOpenCodeServerExecutable(tempRoot);
    process.env[pathKey] = `${tempRoot}${path.delimiter}${previousPath || ''}`;
    process.env.OPENCODE_ARGS_CAPTURE = argsCapturePath;
    process.env.OPENCODE_HOLD_FOR_STEER = '1';

    const runPromise = opencodeRuntime.run(
      'run checks',
      { sessionId: 'app-opencode-steer', cwd: tempRoot },
      writer,
      {
        ...runtimeContext,
        resolveProviderSessionId: () => null,
      },
    );

    await toolSeen;

    const accepted = await opencodeRuntime.injectMessage('app-opencode-steer', 'also verify docs', { cwd: tempRoot });
    assert.equal(accepted, true);

    await runPromise;

    const capture = JSON.parse(await readFile(argsCapturePath, 'utf8'));
    assert.equal(capture.prompts.length, 2);
    assert.equal(capture.prompts[0].body.parts[0].text, 'run checks');
    assert.equal(capture.prompts[1].body.parts[0].text, 'also verify docs');
    assert.deepEqual(capture.aborts, []);
    assert.ok(messages.some((msg) => msg.kind === 'text' && msg.content === 'steered reply: also verify docs'));
    assert.equal(messages.filter((msg) => msg.kind === 'complete').length, 1);
  } finally {
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    if (previousArgsCapture === undefined) delete process.env.OPENCODE_ARGS_CAPTURE;
    else process.env.OPENCODE_ARGS_CAPTURE = previousArgsCapture;
    if (previousHold === undefined) delete process.env.OPENCODE_HOLD_FOR_STEER;
    else process.env.OPENCODE_HOLD_FOR_STEER = previousHold;
    await rm(tempRoot, { recursive: true, force: true });
  }
});
