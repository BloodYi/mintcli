import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import FolderBrowserModal from '@/modules/project-creation-wizard/FolderBrowserModal';
import { api } from '@/shared/api';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
});

test('FolderBrowserModal supports switching quick roots, jumping to typed paths and selecting the current location', async () => {
  const browseSpy = vi.spyOn(api, 'browseFilesystem').mockImplementation(async (dirPath?: string | null) => {
    if (dirPath === '/mnt/data') {
      return json({
        path: '/mnt/data',
        suggestions: [{ name: 'datasets', path: '/mnt/data/datasets', type: 'directory' }],
        roots: [
          { label: 'ubuntu', path: '/home/ubuntu' },
          { label: '/mnt/data', path: '/mnt/data' },
        ],
      });
    }
    return json({
      path: '/home/ubuntu',
      suggestions: [{ name: 'projects', path: '/home/ubuntu/projects', type: 'directory' }],
      roots: [
        { label: 'ubuntu', path: '/home/ubuntu' },
        { label: '/mnt/data', path: '/mnt/data' },
      ],
    });
  });

  const onSelected = vi.fn();
  render(
    <FolderBrowserModal
      isOpen
      autoAdvanceOnSelect={false}
      onClose={() => undefined}
      onFolderSelected={onSelected}
    />,
  );

  expect(await screen.findByText('projects')).toBeTruthy();
  // Quick-jump root button navigates to /mnt/data.
  fireEvent.click(screen.getByRole('button', { name: '/mnt/data' }));
  expect(await screen.findByText('datasets')).toBeTruthy();
  expect(browseSpy).toHaveBeenCalledWith('/mnt/data');

  // Selecting current location returns /mnt/data.
  fireEvent.click(screen.getByRole('button', { name: /useThisFolder|Use this folder|使用此位置/ }));
  expect(onSelected).toHaveBeenCalledWith('/mnt/data', false);
});
