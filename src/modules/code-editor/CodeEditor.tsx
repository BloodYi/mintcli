import { EditorView } from '@codemirror/view';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MessageSquarePlus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '@/modules/command-palette';
import { useTheme } from '@/shared/context/ThemeContext';
import { addReviewComment, inferFenceLanguage } from '@/shared/reviewComments';
import { useCodeEditorDocument } from '@/modules/code-editor/hooks/useCodeEditorDocument';
import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import { useEditorKeyboardShortcuts } from '@/modules/code-editor/hooks/useEditorKeyboardShortcuts';
import type { CodeEditorFile, CodeEditorGotoTarget } from '@/shared/types';
import { createMinimapExtension, createScrollToFirstChunkExtension, getLanguageExtensions } from '@/modules/code-editor/utils/editorExtensions';
import { getEditorStyles } from '@/modules/code-editor/utils/editorStyles';
import { createEditorToolbarPanelExtension } from '@/modules/code-editor/utils/editorToolbarPanel';
import CodeEditorFooter from '@/modules/code-editor/CodeEditorFooter';
import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';
import CodeEditorLoadingState from '@/modules/code-editor/CodeEditorLoadingState';
import CodeEditorSurface, { type CodeEditorLineSelection } from '@/modules/code-editor/CodeEditorSurface';
import CodeEditorBinaryFile from '@/modules/code-editor/CodeEditorBinaryFile';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';
import type { StructuredPreviewMode } from '@/modules/code-editor/CodeEditorSurface';

const LARGE_TEXT_BYTE_THRESHOLD = 500_000;
const LARGE_TEXT_LINE_THRESHOLD = 6_000;

function detectStructuredPreviewMode(fileName: string): StructuredPreviewMode {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'csv' || ext === 'tsv') return 'table';
  if (ext === 'ipynb') return 'notebook';
  if (ext === 'mmd' || ext === 'mermaid') return 'mermaid';
  return null;
}

type CodeEditorProps = {
  file: CodeEditorFile;
  onClose: () => void;
  // Reports whether the buffer differs from the file on disk, so the owner can
  // guard replacing this editor with another file the same way closing is.
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
};

/** Rendered by the code-editor module's own EditorSidebar, and re-exported on the module barrel, as the full CodeMirror editor for one open file. */
export default function CodeEditor({
  file,
  onClose,
  onUnsavedChangesChange,
  projectPath,
  isSidebar = false,
  isExpanded = false,
  onToggleExpand = null,
  onPopOut = null,
}: CodeEditorProps) {
  const { t } = useTranslation('codeEditor');
  const paletteOps = usePaletteOps();
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showDiff, setShowDiff] = useState(Boolean(file.diffInfo));
  const structuredPreviewKind = useMemo(() => detectStructuredPreviewMode(file.name), [file.name]);
  const [markdownPreview, setMarkdownPreview] = useState(false);
  const [structuredPreviewEnabled, setStructuredPreviewEnabled] = useState(
    () => Boolean(detectStructuredPreviewMode(file.name)) && !file.diffInfo,
  );
  const [forceFullEditor, setForceFullEditor] = useState(false);
  const [lineSelection, setLineSelection] = useState<CodeEditorLineSelection | null>(null);
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentNotice, setCommentNotice] = useState(false);

  useEffect(() => {
    setStructuredPreviewEnabled(Boolean(detectStructuredPreviewMode(file.name)) && !file.diffInfo);
    setForceFullEditor(false);
  }, [file.diffInfo, file.name, file.path]);

  // The code editor follows the app-wide theme; it has no theme of its own.
  const { isDarkMode } = useTheme();

  const {
    wordWrap,
    minimapEnabled,
    showLineNumbers,
    fontSize,
  } = useCodeEditorSettings();

  const {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    isBinary,
    previewKind,
    fileProjectId,
    hasUnsavedChanges,
    handleSave,
    handleDownload,
  } = useCodeEditorDocument({
    file,
    projectPath,
  });

  // Every way of closing (Escape, the header X, the binary and media views)
  // goes through here: a dirty buffer asks first, a clean one closes at once.
  const requestClose = useCallback(() => {
    if (
      hasUnsavedChanges
      && !window.confirm(t('unsavedChanges.confirmClose', 'You have unsaved changes. Close this file and discard them?'))
    ) {
      return;
    }
    onClose();
  }, [hasUnsavedChanges, onClose, t]);

  // Cleared on unmount so a closed editor can never block the next open.
  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedChanges);
    return () => onUnsavedChangesChange?.(false);
  }, [hasUnsavedChanges, onUnsavedChangesChange]);

  // The browser only shows its leave-page prompt while a listener is attached,
  // so one is registered for exactly as long as there is something to lose.
  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Legacy trigger for browsers that ignore preventDefault() here (Chrome/Edge < 119).
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  // Keyed on the file object rather than on the line number: `useEditorSidebar`
  // builds a new one per open, so clicking the same `path:line` reference again
  // jumps again, while editing the open file never re-triggers the jump.
  const gotoTarget = useMemo<CodeEditorGotoTarget | null>(
    () => (file.line ? { line: file.line } : null),
    [file],
  );

  const isMarkdownFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'md' || extension === 'markdown';
  }, [file.name]);

  const isHtmlPreviewFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'html' || extension === 'htm';
  }, [file.name]);

  const isLargeTextFile = useMemo(() => {
    if (file.diffInfo || isMarkdownFile || structuredPreviewKind) return false;
    if (content.length >= LARGE_TEXT_BYTE_THRESHOLD) return true;
    let lines = 1;
    for (let i = 0; i < content.length; i += 1) {
      if (content.charCodeAt(i) === 10) {
        lines += 1;
        if (lines >= LARGE_TEXT_LINE_THRESHOLD) return true;
      }
    }
    return false;
  }, [content, file.diffInfo, isMarkdownFile, structuredPreviewKind]);

  const activePreviewActive = isMarkdownFile
    ? markdownPreview
    : Boolean(structuredPreviewKind && structuredPreviewEnabled);

  const handleTogglePreview = useCallback(() => {
    if (isMarkdownFile) {
      setMarkdownPreview((previous) => !previous);
    } else if (structuredPreviewKind) {
      setStructuredPreviewEnabled((previous) => !previous);
    }
  }, [isMarkdownFile, structuredPreviewKind]);

  const openHtmlPreview = useCallback(() => {
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) return;

    previewWindow.opener = null;
    previewWindow.document.title = file.name;
    previewWindow.document.body.style.margin = '0';

    const iframe = previewWindow.document.createElement('iframe');
    iframe.title = file.name;
    iframe.sandbox.add('allow-forms', 'allow-modals', 'allow-popups', 'allow-scripts');
    iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:white';

    iframe.srcdoc = content;

    previewWindow.document.body.appendChild(iframe);
  }, [content, file.name]);

  const minimapExtension = useMemo(
    () => (
      createMinimapExtension({
        file,
        showDiff,
        minimapEnabled,
        isDarkMode,
      })
    ),
    [file, isDarkMode, minimapEnabled, showDiff],
  );

  const scrollToFirstChunkExtension = useMemo(
    () => createScrollToFirstChunkExtension({ file, showDiff }),
    [file, showDiff],
  );

  const toolbarPanelExtension = useMemo(
    () => (
      createEditorToolbarPanelExtension({
        file,
        showDiff,
        isSidebar,
        isExpanded,
        onToggleDiff: () => setShowDiff((previous) => !previous),
        onPopOut,
        onToggleExpand,
        labels: {
          changes: t('toolbar.changes'),
          previousChange: t('toolbar.previousChange'),
          nextChange: t('toolbar.nextChange'),
          hideDiff: t('toolbar.hideDiff'),
          showDiff: t('toolbar.showDiff'),
          collapse: t('toolbar.collapse'),
          expand: t('toolbar.expand'),
        },
      })
    ),
    [file, isExpanded, isSidebar, onPopOut, onToggleExpand, showDiff, t],
  );

  const extensions = useMemo(() => {
    const allExtensions: Extension[] = [
      ...getLanguageExtensions(file.name),
      ...toolbarPanelExtension,
    ];

    if (file.diffInfo && showDiff && file.diffInfo.old_string !== undefined) {
      allExtensions.push(
        unifiedMergeView({
          original: file.diffInfo.old_string,
          mergeControls: false,
          highlightChanges: true,
          syntaxHighlightDeletions: false,
          gutter: true,
        }),
      );
      allExtensions.push(...minimapExtension);
      allExtensions.push(...scrollToFirstChunkExtension);
    }

    if (wordWrap) {
      allExtensions.push(EditorView.lineWrapping);
    }

    return allExtensions;
  }, [
    file.diffInfo,
    file.name,
    minimapExtension,
    scrollToFirstChunkExtension,
    showDiff,
    toolbarPanelExtension,
    wordWrap,
  ]);

  useEditorKeyboardShortcuts({
    onSave: handleSave,
    onClose: requestClose,
    dependency: content,
  });

  if (loading) {
    return (
      <CodeEditorLoadingState
        isDarkMode={isDarkMode}
        isSidebar={isSidebar}
        loadingText={t('loading', { fileName: file.name })}
      />
    );
  }

  // Natively previewable media (image/pdf/audio/video) is rendered inline
  // instead of showing the generic "cannot be displayed" placeholder.
  if (previewKind) {
    return (
      <CodeEditorMediaPreview
        file={file}
        kind={previewKind}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        onClose={requestClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
        labels={{
          loading: t('filePreview.loading', 'Loading preview...'),
          error: t('filePreview.error', 'Unable to display this file.'),
          openInNewTab: t('filePreview.openInNewTab', 'Open in new tab'),
          fullscreen: t('actions.fullscreen', 'Fullscreen'),
          exitFullscreen: t('actions.exitFullscreen', 'Exit fullscreen'),
          close: t('actions.close', 'Close'),
        }}
      />
    );
  }

  // Binary file display with interactive Hex + ASCII preview
  if (isBinary) {
    return (
      <CodeEditorBinaryFile
        file={file}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        onClose={requestClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
        onDownload={handleDownload}
        title={t('binaryFile.title', 'Binary File')}
        message={t('binaryFile.message', 'The file "{{fileName}}" cannot be displayed in the text editor because it is a binary file.', { fileName: file.name })}
      />
    );
  }

  const outerContainerClassName = isSidebar
    ? 'w-full h-full flex flex-col'
    : `fixed inset-0 z-[9999] md:bg-black/50 md:flex md:items-center md:justify-center md:p-4 ${isFullscreen ? 'md:p-0' : ''}`;

  const innerContainerClassName = isSidebar
    ? 'bg-background flex flex-col w-full h-full'
    : `bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl${
      isFullscreen ? ' md:w-full md:h-full md:rounded-none' : ' md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]'
    }`;

  return (
    <>
      <style>{getEditorStyles(isDarkMode)}</style>
      <div className={outerContainerClassName}>
        <div className={innerContainerClassName}>
          <CodeEditorHeader
            file={file}
            isSidebar={isSidebar}
            isFullscreen={isFullscreen}
            isMarkdownFile={isMarkdownFile || Boolean(structuredPreviewKind)}
            isHtmlPreviewFile={isHtmlPreviewFile}
            markdownPreview={activePreviewActive}
            saving={saving}
            saveSuccess={saveSuccess}
            hasUnsavedChanges={hasUnsavedChanges}
            onToggleMarkdownPreview={handleTogglePreview}
            onOpenHtmlPreview={openHtmlPreview}
            onOpenSettings={() => paletteOps.openSettings('appearance:preferences')}
            onDownload={handleDownload}
            onSave={handleSave}
            onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
            onClose={requestClose}
            labels={{
              showingChanges: t('header.showingChanges'),
              copyPath: t('actions.copyPath', 'Copy file path'),
              pathCopied: t('actions.pathCopied', 'File path copied'),
              editMarkdown: t('actions.editMarkdown'),
              previewMarkdown: t('actions.previewMarkdown'),
              previewHtml: t('actions.previewHtml', 'Open HTML preview in new tab'),
              settings: t('toolbar.settings'),
              download: t('actions.download'),
              save: t('actions.save'),
              saving: t('actions.saving'),
              saved: t('actions.saved'),
              fullscreen: t('actions.fullscreen'),
              exitFullscreen: t('actions.exitFullscreen'),
              close: t('actions.close'),
              unsavedChanges: t('unsavedChanges.indicator', 'Unsaved changes'),
            }}
          />

          {saveError && (
            <div className="border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
              {saveError}
            </div>
          )}

          <div className="flex-1 overflow-hidden">
            <CodeEditorSurface
              content={content}
              fileName={file.name}
              onChange={setContent}
              markdownPreview={markdownPreview}
              isMarkdownFile={isMarkdownFile}
              structuredPreviewMode={structuredPreviewEnabled ? structuredPreviewKind : null}
              isLargeTextMode={isLargeTextFile && !forceFullEditor}
              onSwitchToFullEditor={() => setForceFullEditor(true)}
              isDarkMode={isDarkMode}
              fontSize={fontSize}
              showLineNumbers={showLineNumbers}
              extensions={extensions}
              gotoTarget={gotoTarget}
              onSelectionChange={setLineSelection}
            />
          </div>

          {fileProjectId && (lineSelection || commentOpen || commentNotice) && !activePreviewActive && !(isLargeTextFile && !forceFullEditor) && (
            <div className="border-t border-border bg-muted/30 px-3 py-1.5 text-xs">
              {commentOpen && lineSelection ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-mono font-medium text-primary">
                      批注 {file.path || file.name} (
                      {lineSelection.startLine === lineSelection.endLine
                        ? `L${lineSelection.startLine}`
                        : `L${lineSelection.startLine} to L${lineSelection.endLine}`}
                      )
                    </span>
                    <button
                      type="button"
                      onClick={() => setCommentOpen(false)}
                      className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <textarea
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    rows={2}
                    autoFocus
                    placeholder="输入针对所选代码行的批注或改动要求… (Ctrl/Cmd+Enter 加入对话)"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && commentDraft.trim()) {
                        e.preventDefault();
                        const lines = content.split(/\r\n|\r|\n/).slice(lineSelection.startLine - 1, lineSelection.endLine);
                        addReviewComment({
                          projectId: fileProjectId,
                          source: 'file',
                          filePath: file.path || file.name,
                          rangeLabel: lineSelection.startLine === lineSelection.endLine
                            ? `L${lineSelection.startLine}`
                            : `L${lineSelection.startLine} to L${lineSelection.endLine}`,
                          startLine: lineSelection.startLine,
                          endLine: lineSelection.endLine,
                          excerpt: lines.join('\n'),
                          fenceLanguage: inferFenceLanguage(file.path || file.name),
                          comment: commentDraft.trim(),
                        });
                        setCommentDraft('');
                        setCommentOpen(false);
                        setCommentNotice(true);
                        window.setTimeout(() => setCommentNotice(false), 2500);
                      } else if (e.key === 'Escape') {
                        setCommentOpen(false);
                      }
                    }}
                    className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setCommentOpen(false)}
                      className="rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!commentDraft.trim()}
                      onClick={() => {
                        const lines = content.split(/\r\n|\r|\n/).slice(lineSelection.startLine - 1, lineSelection.endLine);
                        addReviewComment({
                          projectId: fileProjectId,
                          source: 'file',
                          filePath: file.path || file.name,
                          rangeLabel: lineSelection.startLine === lineSelection.endLine
                            ? `L${lineSelection.startLine}`
                            : `L${lineSelection.startLine} to L${lineSelection.endLine}`,
                          startLine: lineSelection.startLine,
                          endLine: lineSelection.endLine,
                          excerpt: lines.join('\n'),
                          fenceLanguage: inferFenceLanguage(file.path || file.name),
                          comment: commentDraft.trim(),
                        });
                        setCommentDraft('');
                        setCommentOpen(false);
                        setCommentNotice(true);
                        window.setTimeout(() => setCommentNotice(false), 2500);
                      }}
                      className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                    >
                      <MessageSquarePlus className="h-3 w-3" />
                      加入对话批注
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {commentNotice
                      ? '已加入对话输入框批注'
                      : lineSelection
                        ? lineSelection.startLine === lineSelection.endLine
                          ? `第 ${lineSelection.startLine} 行`
                          : `已选中 L${lineSelection.startLine}–L${lineSelection.endLine}`
                        : ''}
                  </span>
                  {lineSelection && (
                    <button
                      type="button"
                      onClick={() => {
                        setCommentNotice(false);
                        setCommentOpen(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
                    >
                      <MessageSquarePlus className="h-3 w-3" />
                      批注到对话
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <CodeEditorFooter
            content={content}
            linesLabel={t('footer.lines')}
            charactersLabel={t('footer.characters')}
            shortcutsLabel={t('footer.shortcuts')}
          />
        </div>
      </div>
    </>
  );
}
