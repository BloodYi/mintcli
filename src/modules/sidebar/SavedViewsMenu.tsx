import { useState } from 'react';
import { Bookmark, BookmarkPlus, X } from 'lucide-react';

import type { SidebarSearchMode } from '@/shared/types';
import {
  setLifecycleBucketFilter,
  useSessionLifecycle,
  type SessionLifecycleBucket,
} from '@/modules/sidebar/hooks/useSessionLifecycle';

export type SavedSidebarView = {
  id: string;
  name: string;
  searchMode: SidebarSearchMode;
  searchFilter: string;
  bucketFilter: SessionLifecycleBucket;
  builtIn?: boolean;
};

const STORAGE_KEY = 'mintcli_saved_sidebar_views_v1';

const BUILT_IN_VIEWS: SavedSidebarView[] = [
  { id: 'builtin-running', name: '运行中', searchMode: 'running', searchFilter: '', bucketFilter: 'working', builtIn: true },
  { id: 'builtin-active', name: '待处理', searchMode: 'conversations', searchFilter: '', bucketFilter: 'active', builtIn: true },
  { id: 'builtin-settled', name: '已收尾', searchMode: 'conversations', searchFilter: '', bucketFilter: 'settled', builtIn: true },
];

function readCustomViews(): SavedSidebarView[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedSidebarView[];
    return Array.isArray(parsed) ? parsed.filter((v) => v && typeof v.id === 'string' && typeof v.name === 'string') : [];
  } catch {
    return [];
  }
}

function writeCustomViews(views: SavedSidebarView[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(views));
  } catch {
    // Ignore storage quota errors.
  }
}

type SavedViewsMenuProps = {
  searchMode: SidebarSearchMode;
  searchFilter: string;
  onApplyView: (mode: SidebarSearchMode, filter: string) => void;
};

export default function SavedViewsMenu({
  searchMode,
  searchFilter,
  onApplyView,
}: SavedViewsMenuProps) {
  const lifecycle = useSessionLifecycle();
  const [customViews, setCustomViews] = useState<SavedSidebarView[]>(readCustomViews);
  const [creating, setCreating] = useState(false);
  const [nameDraft, setNameDraft] = useState('');

  const allViews = [...BUILT_IN_VIEWS, ...customViews];

  const handleSaveCurrent = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) return;
    const next: SavedSidebarView = {
      id: `view-${Date.now().toString(36)}`,
      name: trimmed.slice(0, 24),
      searchMode,
      searchFilter,
      bucketFilter: lifecycle.bucketFilter,
    };
    const updated = [...customViews, next];
    setCustomViews(updated);
    writeCustomViews(updated);
    setNameDraft('');
    setCreating(false);
  };

  const handleDelete = (id: string) => {
    const updated = customViews.filter((v) => v.id !== id);
    setCustomViews(updated);
    writeCustomViews(updated);
  };

  const handleSelect = (view: SavedSidebarView) => {
    setLifecycleBucketFilter(view.bucketFilter);
    onApplyView(view.searchMode, view.searchFilter);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <Bookmark className="h-3 w-3 shrink-0 text-muted-foreground/70" aria-hidden="true" />
        {allViews.map((view) => {
          const active = view.searchMode === searchMode
            && view.searchFilter === searchFilter
            && (view.searchMode !== 'conversations' || view.bucketFilter === lifecycle.bucketFilter);
          return (
            <span
              key={view.id}
              className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors ${
                active
                  ? 'border-primary/40 bg-primary/15 text-primary font-medium'
                  : 'border-border/70 bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <button
                type="button"
                onClick={() => handleSelect(view)}
                className="truncate max-w-[90px]"
                title={`切换到视图「${view.name}」`}
              >
                {view.name}
              </button>
              {!view.builtIn && (
                <button
                  type="button"
                  onClick={() => handleDelete(view.id)}
                  aria-label={`删除保存视图 ${view.name}`}
                  className="rounded p-0.5 opacity-60 hover:opacity-100"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </span>
          );
        })}

        <button
          type="button"
          onClick={() => setCreating((prev) => !prev)}
          title="保存当前筛选条件为快捷视图"
          aria-label="保存当前筛选视图"
          className="inline-flex items-center gap-0.5 rounded-md border border-dashed border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-primary/40 hover:text-foreground"
        >
          <BookmarkPlus className="h-2.5 w-2.5" />
          <span>保存视图</span>
        </button>
      </div>

      {creating && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSaveCurrent();
          }}
          className="flex items-center gap-1"
        >
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            placeholder="输入视图名称…"
            autoFocus
            className="h-6 flex-1 rounded-md border border-border bg-background px-2 text-[11px] text-foreground focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={!nameDraft.trim()}
            className="h-6 rounded-md bg-primary px-2 text-[10px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          >
            保存
          </button>
        </form>
      )}
    </div>
  );
}
