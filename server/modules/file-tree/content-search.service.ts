import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { rgPath } from '@vscode/ripgrep';

import { AppError } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

export type ContentSearchMatch = {
  filePath: string;
  relativePath: string;
  line: number;
  column: number;
  lineText: string;
  matchText: string;
};

export type ContentSearchResult = {
  query: string;
  totalMatches: number;
  truncated: boolean;
  engine: 'ripgrep' | 'node';
  matches: ContentSearchMatch[];
};

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-server',
  '.next',
  'build',
  'coverage',
  '.venv',
  '__pycache__',
  'target',
]);

async function runRipgrepSearch(
  projectPath: string,
  options: {
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    glob?: string;
    maxResults: number;
  },
): Promise<ContentSearchResult> {
  const args = [
    '--json',
    '--line-number',
    '--column',
    '--max-filesize',
    '2M',
    '--max-count',
    String(options.maxResults + 1),
  ];
  if (!options.caseSensitive) args.push('-i');
  if (!options.regex) args.push('-F');
  if (options.glob) {
    for (const part of options.glob.split(',').map((s) => s.trim()).filter(Boolean)) {
      args.push('--glob', part);
    }
  }
  args.push('--glob', '!.git/**', '--glob', '!node_modules/**');
  args.push('--', options.query, projectPath);

  let stdout = '';
  try {
    const res = await execFileAsync(rgPath, args, {
      cwd: projectPath,
      timeout: 12_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string };
    // ripgrep exits with status 1 when zero matches are found.
    if (String(err.code) === '1') {
      return {
        query: options.query,
        totalMatches: 0,
        truncated: false,
        engine: 'ripgrep',
        matches: [],
      };
    }
    throw error;
  }

  const matches: ContentSearchMatch[] = [];
  let truncated = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        data?: {
          path?: { text?: string };
          lines?: { text?: string };
          line_number?: number;
          submatches?: Array<{ match?: { text?: string }; start?: number }>;
        };
      };
      if (event.type !== 'match' || !event.data?.path?.text) continue;
      if (matches.length === options.maxResults) {
        truncated = true;
        break;
      }
      const absPath = path.resolve(projectPath, event.data.path.text);
      const relPath = path.relative(projectPath, absPath).replace(/\\/g, '/');
      const firstSub = event.data.submatches?.[0];
      // Ripgrep offsets count UTF-8 bytes. The editor indexes UTF-16 code units.
      const lineText = event.data.lines?.text ?? '';
      const prefix = Buffer.from(lineText).subarray(0, firstSub?.start ?? 0);
      matches.push({
        filePath: absPath,
        relativePath: relPath,
        line: event.data.line_number || 1,
        column: prefix.toString().length + 1,
        lineText: lineText.replace(/\r?\n$/, '').slice(0, 360),
        matchText: (firstSub?.match?.text || options.query).slice(0, 120),
      });
    } catch {
      // Skip malformed line.
    }
  }

  return {
    query: options.query,
    totalMatches: matches.length,
    truncated,
    engine: 'ripgrep',
    matches,
  };
}

async function runNodeFallbackSearch(
  projectPath: string,
  options: {
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    glob?: string;
    maxResults: number;
  },
): Promise<ContentSearchResult> {
  const patterns = options.glob?.split(',').map(part => part.trim()).filter(Boolean) ?? [];
  const includeByDefault = patterns.every(pattern => pattern.startsWith('!'));
  function acceptsFile(relativePath: string): boolean {
    let accepted = includeByDefault;
    // As with ripgrep, later glob rules override earlier matches.
    for (const pattern of patterns) {
      const exclude = pattern.startsWith('!');
      const glob = exclude ? pattern.slice(1) : pattern;
      const target = glob.includes('/') ? relativePath : path.posix.basename(relativePath);
      if (path.posix.matchesGlob(target, glob.replace(/^\//, ''))) accepted = !exclude;
    }
    return accepted;
  }
  const matcher = options.regex
    ? new RegExp(options.query, options.caseSensitive ? 'g' : 'gi')
    : null;
  const needle = options.caseSensitive ? options.query : options.query.toLowerCase();
  const matches: ContentSearchMatch[] = [];
  let truncated = false;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8 || truncated) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (truncated) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const relativePath = path.relative(projectPath, fullPath).split(path.sep).join('/');
        if (!acceptsFile(relativePath)) continue;
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat || stat.size > 512 * 1024) continue;
        const content = await fs.readFile(fullPath, 'utf8').catch(() => '');
        if (!content || content.includes('\u0000')) continue;
        const lines = content.split('\n');
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx];
          let col = -1;
          let matchedText = options.query;
          if (matcher) {
            matcher.lastIndex = 0;
            const m = matcher.exec(lineText);
            if (m) {
              col = m.index;
              matchedText = m[0];
            }
          } else {
            const hay = options.caseSensitive ? lineText : lineText.toLowerCase();
            col = hay.indexOf(needle);
            if (col >= 0) {
              matchedText = lineText.slice(col, col + options.query.length);
            }
          }
          if (col >= 0) {
            if (matches.length === options.maxResults) {
              truncated = true;
              return;
            }
            matches.push({
              filePath: fullPath,
              relativePath,
              line: idx + 1,
              column: col + 1,
              lineText: lineText.replace(/\r$/, '').slice(0, 360),
              matchText: matchedText.slice(0, 120),
            });
          }
        }
      }
    }
  };

  await walk(projectPath, 0);
  return {
    query: options.query,
    totalMatches: matches.length,
    truncated,
    engine: 'node',
    matches,
  };
}

export async function searchProjectContent(
  projectPath: string,
  options: {
    query: string;
    caseSensitive?: boolean;
    regex?: boolean;
    glob?: string;
    maxResults?: number;
  },
): Promise<ContentSearchResult> {
  const query = options.query.trim();
  if (!query) {
    throw new AppError('Search query is required', { code: 'SEARCH_QUERY_REQUIRED', statusCode: 400 });
  }
  const normalized = {
    query,
    caseSensitive: Boolean(options.caseSensitive),
    regex: Boolean(options.regex),
    glob: options.glob?.trim() || undefined,
    maxResults: Math.min(300, Math.max(1, Math.floor(options.maxResults || 150))),
  };
  if (normalized.regex) {
    try {
      new RegExp(normalized.query);
    } catch {
      throw new AppError('Invalid regular expression pattern', { code: 'INVALID_REGEX', statusCode: 400 });
    }
  }
  try {
    return await runRipgrepSearch(projectPath, normalized);
  } catch {
    return runNodeFallbackSearch(projectPath, normalized);
  }
}

export async function readBinaryPreviewChunk(
  projectPath: string,
  requestedPath: string,
  maxBytes = 32 * 1024,
): Promise<{ path: string; size: number; previewBytes: number; base64: string; truncated: boolean }> {
  const resolvedRoot = path.resolve(projectPath);
  const absPath = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(resolvedRoot, requestedPath);
  if (!absPath.startsWith(`${resolvedRoot}${path.sep}`) && absPath !== resolvedRoot) {
    throw new AppError('File path escapes project root', { code: 'PATH_OUT_OF_BOUNDS', statusCode: 403 });
  }
  const realRoot = await fs.realpath(resolvedRoot);
  let realTarget: string;
  try {
    realTarget = await fs.realpath(absPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new AppError('File not found', { code: 'FILE_NOT_FOUND', statusCode: 404 });
    }
    throw error;
  }
  if (!realTarget.startsWith(`${realRoot}${path.sep}`) && realTarget !== realRoot) {
    throw new AppError('File path escapes project root', { code: 'PATH_OUT_OF_BOUNDS', statusCode: 403 });
  }
  const stat = await fs.stat(realTarget);
  if (!stat.isFile()) {
    throw new AppError('Binary preview is only supported for regular files', {
      code: 'NOT_A_FILE',
      statusCode: 400,
    });
  }
  const clampedMax = Math.min(64 * 1024, Math.max(256, maxBytes));
  const bytesToRead = Math.min(stat.size, clampedMax);
  const handle = await fs.open(realTarget, 'r');
  try {
    const buffer = Buffer.alloc(bytesToRead);
    if (bytesToRead > 0) {
      await handle.read(buffer, 0, bytesToRead, 0);
    }
    return {
      path: realTarget,
      size: stat.size,
      previewBytes: bytesToRead,
      base64: buffer.toString('base64'),
      truncated: stat.size > bytesToRead,
    };
  } finally {
    await handle.close();
  }
}
