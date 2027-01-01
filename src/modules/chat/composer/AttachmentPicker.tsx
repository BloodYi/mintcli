import { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { FileIcon, FolderOpen, Images, PaperclipIcon } from 'lucide-react';

import { PromptInputButton } from '@/modules/chat/composer/PromptInput';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

type PickerProps = {
  getInputProps: () => Record<string, unknown>;
  openFiles: () => void;
};

/** ChatComposer offers Android users a choice of attachment source. */
export function AttachmentPicker({ getInputProps, openFiles }: PickerProps) {
  const { t } = useTranslation('chat');
  const label = t('input.attachFiles');
  const android = /Android/i.test(navigator.userAgent);
  const gallery = useRef<HTMLInputElement>(null);
  const manager = useRef<HTMLInputElement>(null);
  // Keep the source menu open until a choice, outside tap or Escape.
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { triggerRef, menuRef, anchor } = useComposerMenuAnchor(open, close, 184);

  async function openManager() {
    close();
    const browser = window as Window & {
      showOpenFilePicker?: (options: { multiple: boolean; startIn: string }) => Promise<FileSystemFileHandle[]>;
    };
    if (!browser.showOpenFilePicker) {
      openFiles();
      return;
    }
    try {
      const handles = await browser.showOpenFilePicker({ multiple: true, startIn: 'downloads' });
      const selected = await Promise.all(handles.map(handle => handle.getFile()));
      // Forward through the same dropzone validation and upload path as the ordinary file input.
      if (!manager.current || !selected.length) return;
      const transfer = new DataTransfer();
      selected.forEach(file => transfer.items.add(file));
      manager.current.files = transfer.files;
      manager.current.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      window.alert(t('input.managerUnavailable', 'Cannot open file manager. Try Files.'));
    }
  }

  return (
    <>
      <input {...getInputProps()} accept={android ? '*/*' : undefined} />
      {android && (
        // Share dropzone's change handler but leave its ref on the general file input.
        <input {...getInputProps()} ref={gallery} accept="image/*" />
      )}
      {android && <input {...getInputProps()} ref={manager} />}
      <PromptInputButton ref={triggerRef} aria-label={label} tooltip={android ? undefined : { content: label }}
        aria-expanded={android ? open : undefined} aria-haspopup={android ? 'dialog' : undefined}
        onClick={() => android ? setOpen(value => !value) : openFiles()}>
        <PaperclipIcon />
      </PromptInputButton>
      {open && anchor && createPortal(
        <div role="dialog" aria-label={label} ref={menuRef}
          className="fixed z-[200] rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl"
          style={{ bottom: anchor.bottom, right: anchor.right, width: anchor.maxWidth }}>
          <button type="button" className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-sm hover:bg-muted"
            onClick={() => {
              close();
              if (gallery.current) {
                gallery.current.value = '';
                gallery.current.click();
              }
            }}>
            <Images size={18} />{t('input.gallery', 'Gallery')}
          </button>
          <button type="button" className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-sm hover:bg-muted"
            onClick={openManager}>
            <FolderOpen size={18} />{t('input.fileManager', 'File manager')}
          </button>
          <button type="button" className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-sm hover:bg-muted"
            onClick={() => { close(); openFiles(); }}>
            <FileIcon size={18} />{t('input.pickFiles', 'Files')}
          </button>
        </div>, document.body)}
    </>
  );
}
