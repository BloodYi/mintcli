import assert from 'node:assert/strict';

import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { clearVerifiedMediaSourceCache } from '@/modules/chat/transcript/markdownMedia';

const readFileBlob = vi.fn();
let enableDirectUrls = false;
const fileContentUrlImpl = (
  projectId: string,
  filePath: string,
  options: { download?: boolean; preview?: boolean; width?: number } = {},
) => {
  const params = new URLSearchParams({ path: filePath });
  if (options.download) params.set('download', '1');
  if (options.preview) params.set('preview', '1');
  if (options.preview && options.width) params.set('w', String(options.width));
  return `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/content?${params.toString()}`;
};
const antigravityDownloadUrlImpl = (filePath: string, options: { inline?: boolean } = {}) => {
  const params = new URLSearchParams({ path: filePath });
  if (options.inline) params.set('inline', '1');
  return `/api/antigravity/download?${params.toString()}`;
};

vi.mock('@/shared/api', () => ({
  api: {
    get fileContentUrl() {
      return enableDirectUrls ? fileContentUrlImpl : undefined;
    },
    get antigravity() {
      return enableDirectUrls ? { downloadUrl: antigravityDownloadUrlImpl } : undefined;
    },
    readFileBlob: (...args: unknown[]) => readFileBlob(...args),
  },
}));

/**
 * Chat markdown that references an image by workspace path has to be fetched
 * through the authenticated files route: a bare <img src="imagenes/x.png">
 * resolves against the web origin and 404s. Web URLs keep loading directly.
 */

const OBJECT_URL = 'blob:mock-image';
// jsdom has no object URLs at all, so these are stubbed for the whole file
// rather than restored per test: React's unmount cleanup, which revokes the
// URL, runs from the setup file's afterEach after this file's hooks.
const createObjectURL = vi.fn(() => OBJECT_URL);
const revokeObjectURL = vi.fn();
URL.createObjectURL = createObjectURL;
URL.revokeObjectURL = revokeObjectURL;

beforeEach(() => {
  enableDirectUrls = false;
  clearVerifiedMediaSourceCache();
  readFileBlob.mockReset();
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
});

const renderInProject = (markdown: string, projectId: string | null = 'project-1') =>
  render(
    <MarkdownWorkspaceContext.Provider value={{ projectId }}>
      <Markdown>{markdown}</Markdown>
    </MarkdownWorkspaceContext.Provider>,
  );

test('a workspace image path is fetched through the project files route and shown as a blob', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole } = renderInProject('Aquí la tienes:\n\n![gato naranja](imagenes/gato.png)\n');

  const img = (await findByRole('img')) as HTMLImageElement;
  assert.equal(img.getAttribute('src'), OBJECT_URL);
  assert.equal(img.alt, 'gato naranja');
  assert.equal(readFileBlob.mock.calls.length, 1);
  assert.deepEqual(readFileBlob.mock.calls[0].slice(0, 2), ['project-1', 'imagenes/gato.png']);
});

test('a leading ./ is dropped before asking the server', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole } = renderInProject('![captura](./out/captura.png)');

  await findByRole('img');
  assert.equal(readFileBlob.mock.calls[0][1], 'out/captura.png');
});

test('web URLs are left to the browser', () => {
  const { getByRole } = renderInProject('![logo](https://example.com/logo.png)');

  const img = getByRole('img') as HTMLImageElement;
  assert.equal(img.getAttribute('src'), 'https://example.com/logo.png');
  assert.equal(readFileBlob.mock.calls.length, 0);
});

test('a missing file falls back to the alt text instead of a broken image', async () => {
  readFileBlob.mockResolvedValue({ ok: false, blob: async () => new Blob() });

  const { findByText, queryByRole } = renderInProject('![gato](imagenes/nada.png)');

  await findByText('gato');
  assert.equal(queryByRole('img'), null);
});

test('without a project the path cannot be resolved and the alt text is shown', async () => {
  const { findByText } = renderInProject('![gato](imagenes/gato.png)', null);

  await findByText('gato');
  assert.equal(readFileBlob.mock.calls.length, 0);
});

test('the image is revoked when the markdown unmounts', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole, unmount } = renderInProject('![gato](imagenes/gato.png)');
  await findByRole('img');
  unmount();

  await waitFor(() => assert.equal(revokeObjectURL.mock.calls[0]?.[0], OBJECT_URL));
});

test('sandbox output paths are preserved for inline images and local downloads', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['bytes']) });
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    assert.equal(this.download, 'report 1.zip');
    assert.equal(this.href, OBJECT_URL);
  });
  try {
    const view = renderInProject('![preview](sandbox:/mnt/data/preview.png) [下载](sandbox:/mnt/data/report%201.zip)');
    await view.findByRole('img');
    view.getByRole('button', { name: '下载' }).click();
    await waitFor(() => assert.equal(anchor.mock.calls.length, 1));
    assert.deepEqual(readFileBlob.mock.calls.map(call => call[1]), ['/mnt/data/preview.png', '/mnt/data/report 1.zip']);
  } finally { anchor.mockRestore(); }
});

test('/api/download?path=... links extract the target file path for MarkdownDownload and inline media preview', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4']) });
  const downloads: string[] = [];
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
  try {
    const view = renderInProject(
      '[下载视频](/api/download?path=/home/ubuntu/video.mp4) [下载文本](/api/download?path=notes%201.txt)',
    );
    await waitFor(() => {
      const video = view.container.querySelector('video');
      assert.ok(video);
      assert.equal(video.getAttribute('src'), OBJECT_URL);
    });
    view.getByRole('button', { name: '下载视频' }).click();
    view.getByRole('button', { name: '下载文本' }).click();
    await waitFor(() => assert.equal(anchor.mock.calls.length, 2));
    assert.ok(readFileBlob.mock.calls.some(call => call[1] === '/home/ubuntu/video.mp4'));
    assert.ok(readFileBlob.mock.calls.some(call => call[1] === 'notes 1.txt'));
    assert.deepEqual(downloads, ['video.mp4', 'notes 1.txt']);
  } finally { anchor.mockRestore(); }
});

test('a workspace video embedded with markdown image syntax renders an inline video player', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'application/mp4' }) });

  const { container, unmount } = renderInProject('![演示视频](videos/demo.mp4)');

  await waitFor(() => {
    const video = container.querySelector('video');
    assert.ok(video);
    assert.equal(video.getAttribute('src'), OBJECT_URL);
    assert.equal(video.controls, true);
  });
  assert.equal(readFileBlob.mock.calls[0]?.[1], 'videos/demo.mp4');

  unmount();
  await waitFor(() => assert.equal(revokeObjectURL.mock.calls[0]?.[0], OBJECT_URL));
});

test('file:// image and video links are preserved and rendered inline', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['bytes']) });

  const { findByRole, container } = renderInProject(
    '![截图](file:///home/ubuntu/shot.png)\n\n[下载图片](/api/download?path=/home/ubuntu/photo.jpg)',
  );

  await waitFor(() => {
    const imgs = container.querySelectorAll('img');
    assert.equal(imgs.length, 2);
  });
  assert.ok(await findByRole('button', { name: '下载图片' }));
  assert.deepEqual(
    readFileBlob.mock.calls.map(call => call[1]),
    ['/home/ubuntu/shot.png', '/home/ubuntu/photo.jpg'],
  );
});

test('embedded video paired with a download link for the same file renders only one video player plus the download button', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'video/mp4' }) });

  const view = renderInProject(
    'v2 成片已完成。\n\n![v2 成片](/home/ubuntu/out/v2.mp4)\n\n[📥 点击下载 v2.mp4](/api/download?path=/home/ubuntu/out/v2.mp4)',
  );

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('video').length, 1);
  });
  assert.ok(view.getByRole('button', { name: '📥 点击下载 v2.mp4' }));
  assert.deepEqual(readFileBlob.mock.calls.map(call => call[1]), ['/home/ubuntu/out/v2.mp4']);
});

test('download link appearing before an embedded image or using relative vs absolute path still deduplicates previews', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const view = renderInProject(
    '[📥 点击下载 shot.png](/api/download?path=/home/ubuntu/out/shot.png)\n\n![预览](out/shot.png)',
  );

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('img').length, 1);
  });
  assert.ok(view.getByRole('button', { name: '📥 点击下载 shot.png' }));
  assert.equal(readFileBlob.mock.calls.length, 1);
});

test('multiple links to the same video without an embed render only one player while keeping each clickable link', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'video/mp4' }) });

  const view = renderInProject(
    '成片：[v2.mp4](file:///home/ubuntu/v2.mp4)\n\n[📥 点击下载 v2.mp4](/api/download?path=/home/ubuntu/v2.mp4)',
  );

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('video').length, 1);
  });
  assert.ok(view.getByRole('button', { name: 'v2.mp4' }));
  assert.ok(view.getByRole('button', { name: '📥 点击下载 v2.mp4' }));
  assert.equal(readFileBlob.mock.calls.length, 1);
});

test('two different absolute paths sharing the same filename keep both previews', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'video/mp4' }) });

  const view = renderInProject(
    '![v1](/home/ubuntu/v1/demo.mp4)\n\n[下载 v2](/api/download?path=/home/ubuntu/v2/demo.mp4)',
  );

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('video').length, 2);
  });
});

test('StreamingMarkdown deduplicates a download link in the pending half when the settled half already embedded the same video', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'video/mp4' }) });

  const view = render(
    <MarkdownWorkspaceContext.Provider value={{ projectId: 'project-1' }}>
      <StreamingMarkdown
        isStreaming
        content={'![成片](/home/ubuntu/v2.mp4)\n\n[📥 点击下载 v2.mp4](/api/download?path=/home/ubuntu/v2.mp4)'}
      />
    </MarkdownWorkspaceContext.Provider>,
  );

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('video').length, 1);
  });
  assert.ok(view.getByRole('button', { name: '📥 点击下载 v2.mp4' }));
});

test('direct streaming URLs render <video> and lazy preview <img> immediately without buffering blobs', async () => {
  enableDirectUrls = true;

  const view = renderInProject(
    '![封面](/home/ubuntu/shot.png)\n\n[📥 点击下载 bella-light-live.mp4](/api/download?path=/home/ubuntu/bella-light-live.mp4)',
  );

  const img = view.getByRole('img') as HTMLImageElement;
  assert.equal(
    img.getAttribute('src'),
    '/api/file-tree/projects/project-1/files/content?path=%2Fhome%2Fubuntu%2Fbella-light-live.mp4'.replace(
      'bella-light-live.mp4',
      'shot.png',
    ) + '&preview=1&w=1280',
  );
  assert.equal(img.getAttribute('loading'), 'lazy');

  const video = view.container.querySelector('video') as HTMLVideoElement;
  assert.ok(video);
  assert.equal(
    video.getAttribute('src'),
    '/api/file-tree/projects/project-1/files/content?path=%2Fhome%2Fubuntu%2Fbella-light-live.mp4',
  );
  assert.equal(video.getAttribute('preload'), 'metadata');
  assert.equal(readFileBlob.mock.calls.length, 0, 'must not eagerly download whole files as blobs');

  const downloadLink = view.getByRole('link', { name: '📥 点击下载 bella-light-live.mp4' }) as HTMLAnchorElement;
  assert.equal(
    downloadLink.getAttribute('href'),
    '/api/file-tree/projects/project-1/files/content?path=%2Fhome%2Fubuntu%2Fbella-light-live.mp4&download=1',
  );
  assert.equal(downloadLink.getAttribute('download'), 'bella-light-live.mp4');

  // Once the video fires loadedmetadata, clicking download uses the 0ms native
  // link fast path without even running a HEAD probe.
  fireEvent.loadedMetadata(video);
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  try {
    fireEvent.click(downloadLink);
    assert.equal(readFileBlob.mock.calls.length, 0);
    assert.ok(view.getByText('已开始下载'));
  } finally {
    clickSpy.mockRestore();
  }
});

test('clicking an unverified direct download runs a 0-byte HEAD probe then triggers native browser download', async () => {
  enableDirectUrls = true;
  readFileBlob.mockResolvedValue({ ok: true, status: 200 });

  const clickedLinks: Array<{ href: string; download: string }> = [];
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clickedLinks.push({ href: this.getAttribute('href') || '', download: this.download });
  });

  try {
    const view = renderInProject('[📥 点击下载 archive.zip](/api/download?path=/home/ubuntu/archive.zip)');
    const link = view.getByRole('link', { name: '📥 点击下载 archive.zip' });
    fireEvent.click(link);

    await waitFor(() => {
      assert.equal(clickedLinks.length, 1);
    });
    assert.equal(readFileBlob.mock.calls.length, 1);
    assert.equal(readFileBlob.mock.calls[0][2]?.method, 'HEAD');
    assert.deepEqual(clickedLinks[0], {
      href: '/api/file-tree/projects/project-1/files/content?path=%2Fhome%2Fubuntu%2Farchive.zip&download=1',
      download: 'archive.zip',
    });
  } finally {
    clickSpy.mockRestore();
  }
});

test('offscreen video stays idle and a fallback blob remains valid until unmount', async () => {
  let show!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      show = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  });
  enableDirectUrls = true;
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4'], { type: 'video/mp4' }) });
  try {
    const view = renderInProject('![clip](clip.mp4)');
    assert.equal(view.container.querySelector('video'), null);
    assert.equal(readFileBlob.mock.calls.length, 0);
    act(() => show());
    const player = view.container.querySelector('video')!;
    assert.equal(player.preload, 'metadata');
    assert.equal(player.getAttribute('src'), fileContentUrlImpl('project-1','clip.mp4'));
    assert.equal(readFileBlob.mock.calls.length, 0);
    fireEvent.error(player);
    fireEvent.error(view.container.querySelector("video")!);
    await waitFor(() => assert.equal(view.container.querySelector('video')?.getAttribute('src'), OBJECT_URL));
    assert.equal(revokeObjectURL.mock.calls.length, 0);
    view.unmount();
    assert.equal(revokeObjectURL.mock.calls.length, 1);
  } finally {
    vi.unstubAllGlobals();
  }
});
