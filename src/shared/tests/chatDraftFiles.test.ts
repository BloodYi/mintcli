import { afterEach, expect, test, vi } from 'vitest';

import { chatDraftFiles } from '@/shared/chatDraftFiles';
import { resetChatDrafts } from '@/shared/chatDrafts';

afterEach(() => {
  resetChatDrafts();
  sessionStorage.clear();
});

test('only uploaded metadata survives reload, under the signed-in user and original scope', async () => {
  chatDraftFiles.hydrate('alice');
  const files = chatDraftFiles.fromHistory([
    'C:\\assets\\capture.jpg',
    { data: 'data:image/png;base64,QUJD' },
    { data: 'data:image/png;base64,**' },
    { path: 'https://other.invalid/private.png' },
    { path: '/uploads/doc.pdf', name: 'doc.pdf', data: 'sensitive' },
  ]);
  chatDraftFiles.write('chat-a', files);
  expect(files).toHaveLength(3);
  const mirror = sessionStorage.getItem('mintcli-draft-files:alice');
  expect(mirror).not.toContain('QUJD');
  expect(mirror).not.toContain('sensitive');
  vi.resetModules();
  const { chatDraftFiles: reloaded } = await import('@/shared/chatDraftFiles');
  reloaded.hydrate('bob');
  expect(reloaded.read('chat-a')).toHaveLength(0);
  reloaded.reset();
  reloaded.hydrate('alice');
  expect(reloaded.read('chat-b')).toHaveLength(0);
  expect(reloaded.read('chat-a').map((file) => file.name)).toEqual(['capture.jpg', 'doc.pdf']);
  expect(reloaded.uploaded(reloaded.read('chat-a')[0])?.path).toBe('C:\\assets\\capture.jpg');
  reloaded.write('chat-a', []);
  expect(sessionStorage.getItem('mintcli-draft-files:alice')).toBeNull();
});

test('uses the original filename for extensionless assets and never mirrors upload response extras', () => {
  chatDraftFiles.hydrate('alice');
  const [file] = chatDraftFiles.fromHistory([
    { path: '/assets/unique-id', mimeType: 'application/octet-stream', name: 'picture.AVIF' },
  ]);
  expect(file.type).toBe('image/avif');
  chatDraftFiles.write('chat-a', [file]);
  const descriptor = { name: 'picture.AVIF', path: '/assets/unique-id', data: 'inline response bytes' };
  chatDraftFiles.rememberUpload(file, descriptor);
  expect(JSON.parse(sessionStorage.getItem('mintcli-draft-files:alice')!)).toEqual([
    ['chat-a', [{ name: 'picture.AVIF', path: '/assets/unique-id' }]],
  ]);
});
