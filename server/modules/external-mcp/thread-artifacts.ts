import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

type Scope = Readonly<{ userId: string; projectId: string; sessionId: string; turnId: string }>;
type Options = {
  authorize: (scope: Scope) => Promise<boolean>;
  ttlMs?: number;
  maxBytes?: number;
};

const chunkSize = 48 * 1024;
const maxFileBytes = 4 * 1024 * 1024;
const maxEntries = 256;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Artifact unavailable');
}

function bind({ userId, projectId, sessionId, turnId }: Scope) {
  const scope = Object.freeze({ userId, projectId, sessionId, turnId });
  check(Object.values(scope).every(value => typeof value === 'string' && value.trim()));
  return scope;
}

function matches(a: Scope, b: Scope) {
  return a.userId === b.userId && a.projectId === b.projectId
    && a.sessionId === b.sessionId && a.turnId === b.turnId;
}

// Internal external-mcp helper. Share one store per process. Only trusted producers
// publish final HTML, and the host binds all four scope fields from verified state.
// Serve decoded HTML as a download, never inline under an authenticated origin.
export function createThreadArtifactStore({
  authorize, ttlMs = 15 * 60_000, maxBytes = 32 * 1024 * 1024,
}: Options) {
  check(Number.isSafeInteger(ttlMs) && ttlMs > 0 && ttlMs <= 2_147_483_647);
  check(Number.isSafeInteger(maxBytes) && maxBytes > 0);
  type Entry = {
    scope: Scope;
    bytes: Buffer;
    metadata: Readonly<{
      artifactId: string; name: string; mimeType: string; size: number;
      sha256: string; chunkSize: number; expiresAt: number;
    }>;
    timer: NodeJS.Timeout;
  };
  const entries = new Map<string, Entry>();
  let used = 0;
  let reserved = 0;

  async function requireAccess(scope: Scope) {
    try {
      check(await authorize(scope) === true);
    } catch {
      throw new Error('Artifact unavailable');
    }
  }

  function remove(entry: Entry) {
    if (!entries.delete(entry.metadata.artifactId)) return;
    clearTimeout(entry.timer);
    used -= entry.bytes.length;
    entry.bytes.fill(0);
  }

  function expire() {
    const now = Date.now();
    for (const entry of entries.values()) {
      if (entry.metadata.expiresAt <= now) remove(entry);
    }
  }

  async function publishTaskHtml(owner: Scope, html: Buffer) {
    const scope = bind(owner);
    expire();
    check(Buffer.isBuffer(html) && html.length > 0 && html.length <= maxFileBytes);
    check(entries.size + reserved < maxEntries && used + html.length <= maxBytes);
    // Copy and reserve before yielding so concurrent publishers cannot oversubscribe.
    const bytes = Buffer.alloc(html.length);
    bytes.set(html);
    used += bytes.length;
    reserved++;
    try {
      check(isUtf8(bytes) && /^\s*(?:<!doctype html>|<html[\s>])/i.test(bytes.toString('utf8', 0, 256)));
      await requireAccess(scope);
      const artifactId = randomUUID();
      const metadata = Object.freeze({
        artifactId, name: 'report.html', mimeType: 'text/html', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        chunkSize, expiresAt: Date.now() + ttlMs,
      });
      const timer = setTimeout(() => remove(entry), ttlMs).unref();
      const entry: Entry = { scope, bytes, metadata, timer };
      entries.set(artifactId, entry);
      return metadata;
    } catch {
      used -= bytes.length;
      bytes.fill(0);
      throw new Error('Artifact unavailable');
    } finally {
      reserved--;
    }
  }

  async function list(caller: Scope) {
    const scope = bind(caller);
    await requireAccess(scope);
    expire();
    return [...entries.values()].filter(entry => matches(entry.scope, scope)).map(entry => entry.metadata);
  }

  async function read(caller: Scope, artifactId: string, offset = 0, length = chunkSize) {
    const scope = bind(caller);
    check(Number.isSafeInteger(offset) && offset >= 0);
    check(Number.isSafeInteger(length) && length > 0 && length <= chunkSize);
    await requireAccess(scope);
    // Lookup after authorization so expiry or release during the await takes effect.
    expire();
    const entry = entries.get(artifactId);
    check(entry && matches(entry.scope, scope) && offset < entry.bytes.length);
    const end = Math.min(entry.bytes.length, offset + length);
    return {
      ...entry.metadata, offset, nextOffset: end === entry.bytes.length ? null : end,
      base64: entry.bytes.toString('base64', offset, end),
    };
  }

  // Trusted producer lifecycle only. Cleanup remains possible after access revocation.
  function release(owner: Scope, artifactId: string) {
    const entry = entries.get(artifactId);
    if (!entry || !matches(entry.scope, bind(owner))) return false;
    remove(entry);
    return true;
  }

  return { publishTaskHtml, list, read, release };
}
