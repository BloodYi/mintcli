import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen, MapPin } from 'lucide-react';

import { Button, Input } from '@/shared/ui';
import { browseFilesystemFolders } from '@/modules/project-creation-wizard/utils/workspaceApi';
import { getSuggestionRootPath } from '@/modules/project-creation-wizard/utils/pathUtils';
import type { FolderSuggestion } from '@/shared/types';
import FolderBrowserModal from '@/modules/project-creation-wizard/FolderBrowserModal';

type WorkspacePathFieldProps = {
  value: string;
  disabled?: boolean;
  onChange: (path: string) => void;
  onAdvanceToConfirm: () => void;
};

/** Rendered by StepConfiguration to enter the workspace path with folder autocompletion and a browse button. */
export default function WorkspacePathField({
  value,
  disabled = false,
  onChange,
  onAdvanceToConfirm,
}: WorkspacePathFieldProps) {
  const { t } = useTranslation();
  const [pathSuggestions, setPathSuggestions] = useState<FolderSuggestion[]>([]);
  const [showPathDropdown, setShowPathDropdown] = useState(false);
  const [showFolderBrowser, setShowFolderBrowser] = useState(false);
  const [browserStartPath, setBrowserStartPath] = useState<string | undefined>(undefined);
  const [defaultRoot, setDefaultRoot] = useState('');
  const [rootShortcuts, setRootShortcuts] = useState<Array<{ label: string; path: string }>>([]);

  useEffect(() => {
    let active = true;
    void browseFilesystemFolders('~')
      .then((result) => {
        if (!active) return;
        if (result.path) setDefaultRoot(result.path);
        if (result.roots.length > 0) setRootShortcuts(result.roots);
      })
      .catch(() => {
        // Optional bootstrap hint; manual path entry and explicit browsing still work.
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (value.trim().length <= 2) {
      setPathSuggestions([]);
      setShowPathDropdown(false);
      return;
    }

    // Debounce path lookup to avoid firing a request for every keystroke.
    const timerId = window.setTimeout(async () => {
      try {
        const directoryPath = getSuggestionRootPath(value);
        const result = await browseFilesystemFolders(directoryPath);
        const normalizedInput = value.toLowerCase();

        const matchingSuggestions = result.suggestions
          .filter((suggestion) => {
            const normalizedSuggestion = suggestion.path.toLowerCase();
            return (
              normalizedSuggestion.startsWith(normalizedInput) &&
              normalizedSuggestion !== normalizedInput
            );
          })
          .slice(0, 5);

        setPathSuggestions(matchingSuggestions);
        setShowPathDropdown(matchingSuggestions.length > 0);
      } catch (error) {
        console.error('Failed to load path suggestions:', error);
      }
    }, 200);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [value]);

  const handleSuggestionSelect = useCallback(
    (suggestion: FolderSuggestion) => {
      onChange(suggestion.path);
      setShowPathDropdown(false);
    },
    [onChange],
  );

  const handleFolderSelected = useCallback(
    (selectedPath: string, advanceToConfirm: boolean) => {
      onChange(selectedPath);
      setShowFolderBrowser(false);
      setBrowserStartPath(undefined);
      if (advanceToConfirm) {
        onAdvanceToConfirm();
      }
    },
    [onAdvanceToConfirm, onChange],
  );

  const openBrowserAt = useCallback((startPath?: string) => {
    setBrowserStartPath(startPath);
    setShowFolderBrowser(true);
  }, []);

  return (
    <>
      <div className="relative flex gap-2">
        <div className="relative flex-1">
          <Input
            type="text"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={defaultRoot ? `${defaultRoot}/my-project` : '/path/to/project/workspace'}
            className="w-full"
            disabled={disabled}
          />

          {showPathDropdown && pathSuggestions.length > 0 && (
            <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-700 dark:bg-gray-800">
              {pathSuggestions.map((suggestion) => (
                <button
                  key={suggestion.path}
                  type="button"
                  onClick={() => handleSuggestionSelect(suggestion)}
                  className="w-full px-4 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  <div className="font-medium text-gray-900 dark:text-white">{suggestion.name}</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{suggestion.path}</div>
                </button>
              ))}
            </div>
          )}
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={() => openBrowserAt(value.trim() || defaultRoot || '~')}
          className="shrink-0 gap-1.5 px-3"
          title={t('common:misc.browseFolders')}
          disabled={disabled}
        >
          <FolderOpen className="h-4 w-4" />
          <span className="text-xs sm:text-sm">{t('common:misc.chooseLocation', '选择位置')}</span>
        </Button>
      </div>

      {rootShortcuts.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="inline-flex items-center gap-1 text-gray-500 dark:text-gray-400">
            <MapPin className="h-3 w-3" />
            {t('folderBrowser.quickLocations', '快捷位置：')}
          </span>
          {rootShortcuts.map((root) => (
            <button
              key={root.path}
              type="button"
              disabled={disabled}
              onClick={() => openBrowserAt(root.path)}
              className="rounded-md border border-gray-200 bg-gray-50 px-2 py-0.5 font-mono text-gray-700 transition-colors hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-900/60 dark:text-gray-300 dark:hover:border-blue-500 dark:hover:bg-blue-900/30 dark:hover:text-blue-300"
              title={root.path}
            >
              {root.path}
            </button>
          ))}
        </div>
      )}

      <FolderBrowserModal
        isOpen={showFolderBrowser}
        initialPath={browserStartPath}
        autoAdvanceOnSelect={false}
        onClose={() => {
          setShowFolderBrowser(false);
          setBrowserStartPath(undefined);
        }}
        onFolderSelected={handleFolderSelected}
      />
    </>
  );
}
