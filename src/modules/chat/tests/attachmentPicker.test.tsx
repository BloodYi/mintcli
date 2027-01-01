import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useDropzone } from 'react-dropzone';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { AttachmentPicker } from '@/modules/chat/composer/AttachmentPicker';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Picker({ receive }: { receive: (files: File[]) => void }) {
  const { getInputProps, open } = useDropzone({ onDrop: files => receive(files), noClick: true });
  return <AttachmentPicker getInputProps={getInputProps} openFiles={open} />;
}

test('Android offers images and files through the same dropzone', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  const receive = vi.fn();
  const { container } = render(<Picker receive={receive} />);
  const trigger = screen.getByRole('button');
  const files = container.querySelector<HTMLInputElement>('[accept="*/*"]')!;
  const images = container.querySelector<HTMLInputElement>('[accept="image/*"]')!;
  const imageClick = vi.spyOn(images, 'click');
  const fileClick = vi.spyOn(files, 'click');
  const photos = ['a.png', 'b.png'].map(name => new File([], name, { type: 'image/png' }));
  for (const count of [1, 2]) {
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText(/Gallery|图库/));
    expect(imageClick).toHaveBeenCalledTimes(count);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.change(images, { target: { files: photos } });
    await waitFor(() => expect(receive).toHaveBeenCalledTimes(count));
    expect(receive).toHaveBeenLastCalledWith(photos);
  }
  fireEvent.click(trigger);
  const manager = vi.fn().mockRejectedValue(new DOMException('Cancel', 'AbortError'));
  vi.stubGlobal('showOpenFilePicker', manager);
  fireEvent.click(await screen.findByText(/File manager|文件管理/));
  expect(manager).toHaveBeenCalledWith({ multiple: true, startIn: 'downloads' });
  expect(fileClick).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText(/^(Files|文件)$/));
  expect(fileClick).toHaveBeenCalledOnce();
  fireEvent.click(trigger);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('other platforms open the existing file picker directly', () => {
  const openFiles = vi.fn();
  render(<AttachmentPicker getInputProps={() => ({ type: 'file' })} openFiles={openFiles} />);
  fireEvent.click(screen.getByRole('button'));
  expect(openFiles).toHaveBeenCalledOnce();
});
