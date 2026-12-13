import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import BrowserDeviceToolbar from '@/modules/browser-use/BrowserDeviceToolbar';

describe('BrowserDeviceToolbar', () => {
  it('applies device presets, rotates orientation, and triggers screen recording', () => {
    const onApplyViewport = vi.fn();
    const onToggleRecording = vi.fn();
    const onDownloadRecording = vi.fn();

    render(
      <BrowserDeviceToolbar
        viewport={{ width: 1280, height: 800 }}
        disabled={false}
        onApplyViewport={onApplyViewport}
        isRecording={false}
        recordingSeconds={0}
        lastRecording={null}
        uploadingRecording={false}
        onToggleRecording={onToggleRecording}
        onDownloadRecording={onDownloadRecording}
      />,
    );

    fireEvent.click(screen.getByTitle('iPhone (390×844)'));
    expect(onApplyViewport).toHaveBeenCalledWith(390, 844, 'iPhone');

    fireEvent.click(screen.getByTitle('旋转横竖屏'));
    expect(onApplyViewport).toHaveBeenCalledWith(800, 1280, 'Rotated 800x1280');

    fireEvent.click(screen.getByTitle('开始录制浏览器画面 (WebM)'));
    expect(onToggleRecording).toHaveBeenCalledTimes(1);
  });
});
