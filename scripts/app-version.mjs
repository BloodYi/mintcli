import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// The version lives beside the sources, so whatever deploys or publishes them carries it along.
const VERSION_FILE = 'server/version.json';

// `server` holds what only a restart puts into effect; `app` is everything else a release can change.
const SOURCES = {
  server: ['server', 'shared', 'package-lock.json'],
  app: ['src', 'plugins', 'native', 'index.html', 'package.json', 'vite.config.js'],
};
// Tests, documentation and the bridge's own runtime data do not make a release.
const IGNORED = /^(?:\..*|node_modules|__pycache__|tests|scratch|data|test_.*\.py|.*\.test\.[a-z]+|.*\.md)$/;

function sourceFiles(root, relative) {
  const stat = fs.statSync(path.join(root, relative), { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return relative === VERSION_FILE ? [] : [relative];
  return fs.readdirSync(path.join(root, relative))
    .filter(name => !IGNORED.test(name))
    .flatMap(name => sourceFiles(root, `${relative}/${name}`));
}

function fingerprint(root, sources) {
  const hash = createHash('sha256');
  for (const file of sources.flatMap(source => sourceFiles(root, source)).sort()) {
    hash.update(`${file}\0`).update(createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest());
  }
  return hash.digest('hex');
}

/**
 * Reads the version of these sources. With `advance`, sources that differ from the ones last built get
 * the next patch number first; building the same sources again keeps the number.
 * `server` is the version that last changed the server, i.e. the oldest process this client can work with.
 */
export function appVersion(root, { advance = false } = {}) {
  const file = path.join(root, VERSION_FILE);
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!advance) return recorded;

  const sources = Object.fromEntries(Object.entries(SOURCES).map(([name, paths]) => [name, fingerprint(root, paths)]));
  const serverChanged = sources.server !== recorded.sources?.server;
  if (!serverChanged && sources.app === recorded.sources?.app) return recorded;

  const [major, minor, patch] = recorded.version.split('.').map(Number);
  // People read 1.0.99 as v1.99, so the release after it is 2.0.0, v2.00.
  const version = minor === 0 && patch >= 99 ? `${major + 1}.0.0` : `${major}.${minor}.${patch + 1}`;
  const next = { version, server: serverChanged ? version : recorded.server, sources };
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return next;
}
