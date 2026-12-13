import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen } from 'lucide-react';

export type DiffTreeEntry = {
  path: string;
  badge?: string;
  additions?: number;
  deletions?: number;
};

type TreeNode = {
  name: string;
  fullPath: string;
  isFile: boolean;
  entry?: DiffTreeEntry;
  children: TreeNode[];
};

function buildDiffFileTree(entries: readonly DiffTreeEntry[]): TreeNode[] {
  const root: TreeNode[] = [];

  for (const entry of entries) {
    const parts = entry.path.replace(/\\/g, '/').split('/').filter(Boolean);
    let level = root;
    let currentPath = '';
    parts.forEach((segment, idx) => {
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const isFile = idx === parts.length - 1;
      let node = level.find((item) => item.name === segment && item.isFile === isFile);
      if (!node) {
        node = {
          name: segment,
          fullPath: currentPath,
          isFile,
          entry: isFile ? entry : undefined,
          children: [],
        };
        level.push(node);
      }
      level = node.children;
    });
  }

  // Compress single-child folder chains (e.g. src/modules/git-panel) and sort folders before files.
  const compactAndSort = (nodes: TreeNode[]): TreeNode[] => {
    const processed = nodes.map((node) => {
      if (node.isFile) return node;
      let cur: TreeNode = { ...node, children: compactAndSort(node.children) };
      while (!cur.isFile && cur.children.length === 1 && !cur.children[0].isFile) {
        const only = cur.children[0];
        cur = {
          ...only,
          name: `${cur.name}/${only.name}`,
        };
      }
      return cur;
    });

    return processed.sort((a, b) => {
      if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  };

  return compactAndSort(root);
}

type DiffFileTreeProps = {
  entries: DiffTreeEntry[];
  activePath?: string | null;
  expandedFilePaths?: ReadonlySet<string>;
  onSelectFile: (filePath: string) => void;
};

/**
 * Compact collapsible folder tree for reviewing multi-file diffs across
 * Changes, Compare, and Turn Diffs views.
 */
export default function DiffFileTree({
  entries,
  activePath,
  expandedFilePaths,
  onSelectFile,
}: DiffFileTreeProps) {
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const tree = useMemo(() => buildDiffFileTree(entries), [entries]);

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderNodes = (nodes: TreeNode[], depth: number) =>
    nodes.map((node) => {
      if (!node.isFile) {
        const isCollapsed = collapsedDirs.has(node.fullPath);
        return (
          <div key={`dir:${node.fullPath}`}>
            <button
              type="button"
              onClick={() => toggleDir(node.fullPath)}
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="flex w-full items-center gap-1.5 py-1 pr-2 text-left text-[11px] font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronDown className="h-3 w-3 shrink-0" />
              )}
              {isCollapsed ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500/80" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500/80" />
              )}
              <span className="truncate">{node.name}</span>
            </button>
            {!isCollapsed && renderNodes(node.children, depth + 1)}
          </div>
        );
      }

      const filePath = node.entry?.path || node.fullPath;
      const isSelected = activePath === filePath || Boolean(expandedFilePaths?.has(filePath));
      return (
        <button
          key={`file:${filePath}`}
          type="button"
          onClick={() => onSelectFile(filePath)}
          style={{ paddingLeft: `${depth * 12 + 16}px` }}
          title={filePath}
          className={`flex w-full items-center justify-between gap-1.5 py-1 pr-2 text-left text-[11px] transition-colors ${
            isSelected
              ? 'bg-primary/10 font-medium text-primary'
              : 'text-foreground/85 hover:bg-accent/50'
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <FileCode2 className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate font-mono">{node.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
            {node.entry?.badge && (
              <span className="rounded bg-muted px-1 text-[9px] font-semibold text-muted-foreground">
                {node.entry.badge}
              </span>
            )}
            {typeof node.entry?.additions === 'number' && node.entry.additions > 0 && (
              <span className="text-emerald-600 dark:text-emerald-400">+{node.entry.additions}</span>
            )}
            {typeof node.entry?.deletions === 'number' && node.entry.deletions > 0 && (
              <span className="text-red-600 dark:text-red-400">-{node.entry.deletions}</span>
            )}
          </span>
        </button>
      );
    });

  if (entries.length === 0) return null;

  return (
    <div className="max-h-56 overflow-y-auto border-b border-border/60 bg-muted/20 py-1">
      {renderNodes(tree, 0)}
    </div>
  );
}
