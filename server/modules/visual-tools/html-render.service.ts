import fs from 'node:fs';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

export type HtmlRenderInput = {
  title?: string;
  html: string;
  height?: number;
  projectPath?: string | null;
  localImages?: Record<string, string>;
};

export type HtmlRenderArtifact = {
  title: string;
  height: number;
  sanitizedHtml: string;
  embeddedImageCount: number;
  blockedExternalUrls: string[];
};

const MAX_HTML_BYTES = 256 * 1024;
const MAX_LOCAL_IMAGE_BYTES = 4 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/**
 * Checks whether a URL targets a loopback, private, link-local, or internal
 * address so sandboxed HTML replies cannot probe internal networks.
 */
export function isPrivateOrInternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost'
      || host === '0.0.0.0'
      || host === '::1'
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || host.startsWith('fc')
      || host.startsWith('fd')
      || host.startsWith('fe80:')
    ) {
      return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 127 || a === 10 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function inlineLocalImage(projectPath: string, relativeOrAbs: string): string | null {
  const root = path.resolve(projectPath);
  const candidate = path.isAbsolute(relativeOrAbs)
    ? path.resolve(relativeOrAbs)
    : path.resolve(root, relativeOrAbs);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(candidate)) return null;
  const stat = fs.statSync(candidate);
  if (!stat.isFile() || stat.size > MAX_LOCAL_IMAGE_BYTES) return null;
  const ext = path.extname(candidate).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return null;
  const base64 = fs.readFileSync(candidate).toString('base64');
  return `data:${mime};base64,${base64}`;
}

export function buildSandboxedHtmlDocument(input: HtmlRenderInput): HtmlRenderArtifact {
  const rawHtml = String(input.html || '');
  if (!rawHtml.trim()) {
    throw new AppError('html content is required for html_render.', {
      code: 'HTML_REQUIRED',
      statusCode: 400,
    });
  }
  if (Buffer.byteLength(rawHtml, 'utf8') > MAX_HTML_BYTES) {
    throw new AppError(`html_render payload exceeds ${MAX_HTML_BYTES} bytes limit.`, {
      code: 'HTML_TOO_LARGE',
      statusCode: 400,
    });
  }

  const blockedExternalUrls: string[] = [];
  let processed = rawHtml.replace(
    /\b(https?|wss?):\/\/[^\s"'<>)]+/gi,
    (match) => {
      if (isPrivateOrInternalUrl(match)) {
        blockedExternalUrls.push(match);
        return 'about:blank#blocked-internal-url';
      }
      return match;
    },
  );

  let embeddedImageCount = 0;
  if (input.projectPath) {
    // Support explicit localImages map: `{{img:key}}` or `local://relative/path.png`
    if (input.localImages && typeof input.localImages === 'object') {
      for (const [key, relPath] of Object.entries(input.localImages)) {
        const dataUri = inlineLocalImage(input.projectPath, String(relPath));
        if (dataUri) {
          processed = processed.split(`{{img:${key}}}`).join(dataUri);
          embeddedImageCount += 1;
        }
      }
    }
    processed = processed.replace(/local:\/\/([^"'<>\s]+)/g, (match, relPath: string) => {
      const dataUri = inlineLocalImage(input.projectPath!, decodeURIComponent(relPath));
      if (dataUri) {
        embeddedImageCount += 1;
        return dataUri;
      }
      return match;
    });
  }

  const height = Number.isFinite(Number(input.height))
    ? Math.min(1200, Math.max(120, Math.round(Number(input.height))))
    : 420;
  const title = (input.title || 'Visual Output').trim().slice(0, 120);

  const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
  const themeAndResizeBootstrap = `
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff;
    --fg: #111827;
    --muted: #6b7280;
    --border: #e5e7eb;
    --card: #f9fafb;
    --accent: #6366f1;
  }
  html.dark {
    --bg: #0f172a;
    --fg: #f1f5f9;
    --muted: #94a3b8;
    --border: #1e293b;
    --card: #1e293b;
    --accent: #818cf8;
  }
  html, body {
    margin: 0;
    padding: 12px;
    background: var(--bg);
    color: var(--fg);
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    box-sizing: border-box;
  }
  *, *::before, *::after { box-sizing: inherit; }
</style>
<script>
  window.addEventListener('message', function(ev) {
    if (ev.data && ev.data.type === 'mintcli:theme') {
      document.documentElement.classList.toggle('dark', ev.data.theme === 'dark');
    }
  });
  function notifyHeight() {
    var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
    window.parent.postMessage({ type: 'mintcli:html-render-height', height: Math.min(1400, Math.max(120, h + 16)) }, '*');
  }
  window.addEventListener('load', notifyHeight);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(notifyHeight).observe(document.documentElement);
  }
</script>`;

  const hasHtmlShell = /<html[\s>]/i.test(processed);
  const sanitizedHtml = hasHtmlShell
    ? processed.replace(/<head[^>]*>/i, (tag) => `${tag}${themeAndResizeBootstrap}`)
    : `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title.replace(/</g, '&lt;')}</title>${themeAndResizeBootstrap}</head><body>${processed}</body></html>`;

  return {
    title,
    height,
    sanitizedHtml,
    embeddedImageCount,
    blockedExternalUrls,
  };
}
