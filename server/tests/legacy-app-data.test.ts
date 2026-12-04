import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { migrateLegacyAppDataDirs } from '@/legacy-app-data.js';

// The rename moved app data from ~/.cloudcli and ~/.claude-code-ui into ~/.mintcli.
// Old absolute paths (in transcripts, plugin code and MCP configs) must keep resolving.

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-legacy-home-'));
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('~/.cloudcli becomes ~/.mintcli and the old name links to it', () => {
  const home = makeHome();
  try {
    write(path.join(home, '.cloudcli', 'assets', 'a.png'), 'png');
    migrateLegacyAppDataDirs(home);
    assert.equal(fs.lstatSync(path.join(home, '.mintcli')).isDirectory(), true);
    assert.equal(fs.readlinkSync(path.join(home, '.cloudcli')), '.mintcli');
    assert.equal(fs.readFileSync(path.join(home, '.cloudcli', 'assets', 'a.png'), 'utf8'), 'png');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('~/.claude-code-ui entries move into ~/.mintcli without overwriting newer ones', () => {
  const home = makeHome();
  try {
    write(path.join(home, '.mintcli', 'plugins.json'), 'new');
    write(path.join(home, '.claude-code-ui', 'plugins.json'), 'old');
    write(path.join(home, '.claude-code-ui', 'plugin-data', 'x', 'state.json'), '{}');
    migrateLegacyAppDataDirs(home);
    assert.equal(fs.readFileSync(path.join(home, '.mintcli', 'plugins.json'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(home, '.mintcli', 'plugin-data', 'x', 'state.json'), 'utf8'), '{}');
    // A clash stays behind, so the old directory is kept rather than replaced.
    assert.equal(fs.lstatSync(path.join(home, '.claude-code-ui')).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(path.join(home, '.claude-code-ui')), ['plugins.json']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an emptied ~/.claude-code-ui is replaced by a link, and a second run changes nothing', () => {
  const home = makeHome();
  try {
    write(path.join(home, '.claude-code-ui', 'plugins', 'demo', 'manifest.json'), '{}');
    migrateLegacyAppDataDirs(home);
    assert.equal(fs.readlinkSync(path.join(home, '.claude-code-ui')), '.mintcli');
    assert.equal(fs.readFileSync(path.join(home, '.claude-code-ui', 'plugins', 'demo', 'manifest.json'), 'utf8'), '{}');
    migrateLegacyAppDataDirs(home);
    assert.deepEqual(fs.readdirSync(home).sort(), ['.claude-code-ui', '.mintcli']);
    assert.equal(fs.readlinkSync(path.join(home, '.claude-code-ui')), '.mintcli');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a fresh home is left alone', () => {
  const home = makeHome();
  try {
    migrateLegacyAppDataDirs(home);
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
