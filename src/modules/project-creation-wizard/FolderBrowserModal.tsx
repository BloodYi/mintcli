import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, CornerDownLeft, Eye, EyeOff, FolderOpen, FolderPlus, Loader2, X } from 'lucide-react';

import { Button, Input } from '@/shared/ui';
import { browseFilesystemFolders, createFolderInFilesystem } from '@/modules/project-creation-wizard/utils/workspaceApi';
import { getParentPath, joinFolderPath } from '@/modules/project-creation-wizard/utils/pathUtils';
import type { FolderSuggestion } from '@/shared/types';

type FolderBrowserModalProps = {
  isOpen: boolean;
  initialPath?: string;
  autoAdvanceOnSelect: boolean;
  onClose: () => void;
  onFolderSelected: (folderPath: string, advanceToConfirm: boolean) => void;
};

function buildBreadcrumbs(fullPath: string): Array<{ label: string; path: string }> {
  const normalized = fullPath.trim();
  if (!normalized || normalized === '~') {
    return [];
  }
  const isPosix = normalized.startsWith('/');
  const sep = isPosix ? '/' : '\\';
  const rawParts = normalized.split(/[\\/]+/).filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = [];
  let acc = isPosix ? '' : '';
  for (let index = 0; index < rawParts.length; index += 1) {
    const part = rawParts[index];
    if (isPosix) {
      acc = `${acc}/${part}`;
    } else {
      acc = index === 0 ? `${part}\\` : `${acc.replace(/\\+$/, '')}${sep}${part}`;
    }
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

/** Opened by WorkspacePathField so the user can browse the filesystem and pick or create the workspace folder. */
export default function FolderBrowserModal({
  isOpen,
  initialPath,
  autoAdvanceOnSelect,
  onClose,
  onFolderSelected,
}: FolderBrowserModalProps) {
  const { t } = useTranslation();
  const [currentPath, setCurrentPath] = useState('~');
  const [pathInput, setPathInput] = useState('');
  const [roots, setRoots] = useState<Array<{ label: string; path: string }>>([]);
  const [folders, setFolders] = useState<FolderSuggestion[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [showHiddenFolders, setShowHiddenFolders] = useState(false);
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep the loader stable across locale changes: t lands in a ref so an
  // open browser does not reload and snap back to the home folder when the
  // user switches language.
  const loadFoldersRef = useRef<(pathToLoad: string, allowFallback?: boolean) => Promise<void>>();

  const loadFolders = useCallback(async (pathToLoad: string, allowFallback = false) => {
    setLoadingFolders(true);
    setError(null);

    const candidates: string[] = [pathToLoad || '~'];
    if (allowFallback && pathToLoad && pathToLoad !== '~') {
      const parent = getParentPath(pathToLoad);
      if (parent && parent !== pathToLoad) candidates.push(parent);
      candidates.push('~');
    }

    let lastError: unknown = null;
    try {
      for (const candidate of candidates) {
        try {
          const result = await browseFilesystemFolders(candidate);
          setCurrentPath(result.path);
          setPathInput(result.path);
          setFolders(result.suggestions);
          if (result.roots.length > 0) setRoots(result.roots);
          return;
        } catch (candidateError) {
          lastError = candidateError;
        }
      }
      setError(lastError instanceof Error ? lastError.message : t('folderBrowser.loadFailed'));
    } finally {
      setLoadingFolders(false);
    }
  }, [t]);

  useEffect(() => {
    loadFoldersRef.current = loadFolders;
  }, [loadFolders]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const target = initialPath?.trim() || '~';
    void loadFoldersRef.current?.(target, Boolean(initialPath?.trim()));
  }, [isOpen, initialPath]);

  const visibleFolders = useMemo(
    () =>
      folders
        .filter((folder) => showHiddenFolders || !folder.name.startsWith('.'))
        .sort((firstFolder, secondFolder) =>
          firstFolder.name.toLowerCase().localeCompare(secondFolder.name.toLowerCase()),
        ),
    [folders, showHiddenFolders],
  );

  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentPath), [currentPath]);

  const resetNewFolderState = () => {
    setShowNewFolderInput(false);
    setNewFolderName('');
  };

  const handleClose = () => {
    setError(null);
    resetNewFolderState();
    onClose();
  };

  const handleJumpToPath = useCallback(() => {
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    void loadFolders(trimmed, false);
  }, [loadFolders, pathInput]);

  const handleCreateFolder = useCallback(async () => {
    if (!newFolderName.trim()) {
      return;
    }

    setCreatingFolder(true);
    setError(null);

    try {
      const folderPath = joinFolderPath(currentPath, newFolderName);
      const createdPath = await createFolderInFilesystem(folderPath);
      resetNewFolderState();
      await loadFolders(createdPath);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : t('folderBrowser.createFailed'));
    } finally {
      setCreatingFolder(false);
    }
  }, [currentPath, loadFolders, newFolderName, t]);

  const parentPath = getParentPath(currentPath);

  if (!isOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800">
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-100 dark:bg-blue-900/50">
              <FolderOpen className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            </div>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">{t('folderBrowser.title')}</h3>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={showNewFolderInput ? 'default' : 'outline'}
              onClick={() => setShowNewFolderInput((previous) => !previous)}
              className="gap-1.5"
              title={t('folderBrowser.createNew')}
            >
              <FolderPlus className="h-4 w-4" />
              <span className="hidden sm:inline">{t('folderBrowser.createNew')}</span>
            </Button>
            <button
              type="button"
              onClick={() => setShowHiddenFolders((previous) => !previous)}
              className={`rounded-md p-2 transition-colors ${
                showHiddenFolders
                  ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                  : 'text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300'
              }`}
              title={showHiddenFolders ? t('folderBrowser.hideHidden') : t('folderBrowser.showHidden')}
            >
              {showHiddenFolders ? <Eye className="h-5 w-5" /> : <EyeOff className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="rounded-md p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="space-y-2 border-b border-gray-200 bg-gray-50/70 px-4 py-3 dark:border-gray-700 dark:bg-gray-900/40">
          {roots.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-gray-500 dark:text-gray-400">
                {t('folderBrowser.quickLocations', '快捷位置：')}
              </span>
              {roots.map((root) => {
                const active = currentPath === root.path;
                return (
                  <button
                    key={root.path}
                    type="button"
                    onClick={() => void loadFolders(root.path)}
                    className={`rounded-md border px-2 py-0.5 font-mono transition-colors ${
                      active
                        ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                        : 'border-gray-200 bg-white text-gray-700 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300'
                    }`}
                  >
                    {root.path}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-2">
            <Input
              type="text"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleJumpToPath();
                }
              }}
              placeholder={t('folderBrowser.goToPlaceholder', '输入目录路径后回车跳转')}
              className="h-8 flex-1 font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleJumpToPath}
              disabled={!pathInput.trim() || loadingFolders}
              className="h-8 gap-1 px-2.5 text-xs"
            >
              <CornerDownLeft className="h-3.5 w-3.5" />
              {t('folderBrowser.go', '前往')}
            </Button>
          </div>

          {breadcrumbs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-xs text-gray-600 dark:text-gray-400">
              {breadcrumbs.map((crumb, index) => (
                <span key={crumb.path} className="inline-flex items-center gap-1">
                  {index > 0 && <ChevronRight className="h-3 w-3 text-gray-400" />}
                  <button
                    type="button"
                    onClick={() => void loadFolders(crumb.path)}
                    className={`rounded px-1 py-0.5 font-mono hover:bg-gray-200/70 dark:hover:bg-gray-700 ${
                      index === breadcrumbs.length - 1
                        ? 'font-semibold text-gray-900 dark:text-white'
                        : ''
                    }`}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {showNewFolderInput && (
          <div className="border-b border-gray-200 bg-blue-50 px-4 py-3 dark:border-gray-700 dark:bg-blue-900/20">
            <div className="flex items-center gap-2">
              <Input
                type="text"
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                placeholder={t('folderBrowser.newFolderPlaceholder')}
                className="flex-1"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    handleCreateFolder();
                  }
                  if (event.key === 'Escape') {
                    resetNewFolderState();
                  }
                }}
                autoFocus
              />
              <Button
                type="button"
                size="sm"
                onClick={handleCreateFolder}
                disabled={!newFolderName.trim() || creatingFolder}
              >
                {creatingFolder ? <Loader2 className="h-4 w-4 animate-spin" /> : t('folderBrowser.create')}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={resetNewFolderState}>
                {t('common:cancel')}
              </Button>
            </div>
          </div>
        )}

        {error && (
          <div className="px-4 pt-3">
            <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4">
          {loadingFolders ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
            </div>
          ) : (
            <div className="space-y-1">
              {parentPath && (
                <button
                  type="button"
                  onClick={() => void loadFolders(parentPath)}
                  className="flex w-full items-center gap-3 rounded-lg px-4 py-2.5 text-left hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  <FolderOpen className="h-5 w-5 text-gray-400" />
                  <span className="font-medium text-gray-700 dark:text-gray-300">..</span>
                </button>
              )}

              {visibleFolders.length === 0 ? (
                <div className="py-8 text-center text-gray-500 dark:text-gray-400">
                  {t('folderBrowser.noSubfolders')}
                </div>
              ) : (
                visibleFolders.map((folder) => (
                  <div key={folder.path} className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void loadFolders(folder.path)}
                      className="flex flex-1 items-center gap-3 rounded-lg px-4 py-2.5 text-left hover:bg-gray-100 dark:hover:bg-gray-700"
                    >
                      <FolderPlus className="h-5 w-5 text-blue-500" />
                      <span className="font-medium text-gray-900 dark:text-white">
                        {folder.name}
                      </span>
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onFolderSelected(folder.path, autoAdvanceOnSelect)}
                      className="px-3 text-xs"
                    >
                      {t('folderBrowser.select')}
                    </Button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        <div className="border-t border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-2 bg-gray-50 px-4 py-3 dark:bg-gray-900/50">
            <span className="text-sm text-gray-600 dark:text-gray-400">{t('folderBrowser.pathLabel')}</span>
            <code className="flex-1 truncate font-mono text-sm text-gray-900 dark:text-white">
              {currentPath}
            </code>
          </div>
          <div className="flex items-center justify-end gap-2 p-4">
            <Button type="button" variant="outline" onClick={handleClose}>
              {t('common:cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => onFolderSelected(currentPath, autoAdvanceOnSelect)}
              disabled={!currentPath || currentPath === '~' || loadingFolders}
            >
              {t('folderBrowser.useThisFolder')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
