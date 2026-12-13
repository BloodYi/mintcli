import fs from 'node:fs';
import path from 'node:path';

export type ResolvedFavicon = {
  filePath: string;
  mimeType: string;
};

const CANDIDATE_RELATIVE_PATHS = [
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon.ico',
  'public/icon.svg',
  'public/icon.png',
  'public/logo.svg',
  'public/logo.png',
  'src/app/favicon.ico',
  'src/app/icon.svg',
  'src/app/icon.png',
  'app/favicon.ico',
  'app/icon.svg',
  'app/icon.png',
  'static/favicon.svg',
  'static/favicon.png',
  'static/favicon.ico',
  'assets/favicon.svg',
  'assets/favicon.png',
  'assets/favicon.ico',
  'favicon.svg',
  'favicon.png',
  'favicon.ico',
];

const MIME_BY_EXT: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 250;
const cache = new Map<string, { resolved: ResolvedFavicon | null; expiresAt: number }>();

function safeInsideRoot(rootDir: string, candidate: string): string | null {
  const root = path.resolve(rootDir);
  const full = path.resolve(candidate);
  if (!full.startsWith(`${root}${path.sep}`) && full !== root) return null;
  try {
    const realRoot = fs.realpathSync(root);
    const realFull = fs.realpathSync(full);
    if (!realFull.startsWith(`${realRoot}${path.sep}`) && realFull !== realRoot) return null;
    return realFull;
  } catch {
    return null;
  }
}

function tryFile(rootDir: string, candidate: string): ResolvedFavicon | null {
  const safe = safeInsideRoot(rootDir, candidate);
  if (!safe) return null;
  const ext = path.extname(safe).toLowerCase();
  const mimeType = MIME_BY_EXT[ext];
  if (!mimeType) return null;
  try {
    const stat = fs.statSync(safe);
    if (stat.isFile() && stat.size > 0 && stat.size <= 512 * 1024) {
      return { filePath: safe, mimeType };
    }
  } catch {
    return null;
  }
  return null;
}

function resolveFromHtml(projectPath: string, htmlRelPath: string): ResolvedFavicon | null {
  const htmlPath = safeInsideRoot(projectPath, path.join(projectPath, htmlRelPath));
  if (!htmlPath) return null;
  try {
    const stat = fs.statSync(htmlPath);
    if (!stat.isFile() || stat.size > 256 * 1024) return null;
    const html = fs.readFileSync(htmlPath, 'utf8');
    const linkMatches = html.matchAll(/<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/gi);
    for (const match of linkMatches) {
      const hrefMatch = /href=["']([^"']+)["']/i.exec(match[0]);
      const rawHref = hrefMatch?.[1]?.trim();
      if (!rawHref || /^https?:|^data:/i.test(rawHref)) continue;
      const cleaned = rawHref.split(/[?#]/)[0].replace(/^\/+/, '');
      if (!cleaned) continue;
      for (const base of [path.dirname(htmlPath), path.join(projectPath, 'public'), projectPath]) {
        const hit = tryFile(projectPath, path.join(base, cleaned));
        if (hit) return hit;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveProjectFavicon(projectPath: string): ResolvedFavicon | null {
  if (!projectPath || !fs.existsSync(projectPath)) return null;
  const key = path.resolve(projectPath);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.resolved;
  }

  let resolved: ResolvedFavicon | null = null;
  for (const htmlFile of ['index.html', 'public/index.html', 'client/index.html']) {
    resolved = resolveFromHtml(key, htmlFile);
    if (resolved) break;
  }
  if (!resolved) {
    for (const rel of CANDIDATE_RELATIVE_PATHS) {
      resolved = tryFile(key, path.join(key, rel));
      if (resolved) break;
    }
  }

  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, { resolved, expiresAt: Date.now() + CACHE_TTL_MS });
  return resolved;
}
