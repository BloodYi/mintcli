import path from 'node:path';

import ignore from 'ignore';

import type {
  FileTreeDirectoryEntry,
  FileTreeNode,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import {
  AppError,
  FORBIDDEN_WORKSPACE_PATHS,
  normalizeProjectPath,
  readErrorMessage,
  resolvePathUnderRoots,
} from '@/shared/utils.js';

const HARD_EXCLUDED_DIRECTORY_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg',
]);

const IGNORED_DIRECTORY_NAMES = new Set([
  ...HARD_EXCLUDED_DIRECTORY_NAMES,
  'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
  'target', 'vendor',
  '.gradle', '.idea', 'coverage', '.nyc_output',
]);

const COMMON_WORKSPACE_DIRECTORY_NAMES = [
  'Desktop',
  'Documents',
  'Projects',
  'Development',
  'Dev',
  'Code',
  'workspace',
];

// File Tree consumes this guard when recursively listing a project so a very
// broad workspace (for example, a user's home directory) cannot exhaust the
// server heap before the browser has a chance to switch to a narrower project.
const MAXIMUM_FILE_TREE_ENTRIES = 10_000;
const TREE_DEPTH = 10;
// Searching keeps only matched paths and their ancestors. Bound both the response and
// the independent work budget so an uncommon query cannot scan an entire machine.
const MAXIMUM_MATCHES = 500;
const MAXIMUM_SCANNED_ENTRIES = 200_000;
const MAXIMUM_SEARCH_DIRECTORIES = 25_000;

type FileTreeEntryFilter = (entryPath: string, isDirectory: boolean) => boolean;

function includeEntryByHardExclusions(entryPath: string, isDirectory: boolean): boolean {
  return !isDirectory || !HARD_EXCLUDED_DIRECTORY_NAMES.has(path.basename(entryPath));
}

function includeEntryByFallbackDirectoryNames(entryPath: string, isDirectory: boolean): boolean {
  return includeEntryByHardExclusions(entryPath, isDirectory)
    && (!isDirectory || !IGNORED_DIRECTORY_NAMES.has(path.basename(entryPath)));
}

function createFileTreeError(message: string, statusCode: number, code: string): AppError {
  return new AppError(message, { statusCode, code });
}

function readErrorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : null;
}

function permissionBitsToRwx(permissionBits: number): string {
  const read = permissionBits & 4 ? 'r' : '-';
  const write = permissionBits & 2 ? 'w' : '-';
  const execute = permissionBits & 1 ? 'x' : '-';
  return read + write + execute;
}

function validateFilename(name: string): void {
  if (!name.trim()) {
    throw createFileTreeError('Filename cannot be empty', 400, 'INVALID_FILENAME');
  }

  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) {
    throw createFileTreeError('Filename contains invalid characters', 400, 'INVALID_FILENAME');
  }

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) {
    throw createFileTreeError('Filename is a reserved name', 400, 'INVALID_FILENAME');
  }

  if (/^\.+$/.test(name)) {
    throw createFileTreeError('Filename cannot be only dots', 400, 'INVALID_FILENAME');
  }
}

function resolvePathInsideProject(projectRoot: string, targetPath: string): string {
  const resolvedPath = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(projectRoot, targetPath);
  const normalizedProjectRoot = path.resolve(projectRoot) + path.sep;

  if (!resolvedPath.startsWith(normalizedProjectRoot)) {
    throw createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
  }

  return resolvedPath;
}

function expandWorkspacePath(workspaceRoot: string, inputPath: string): string {
  if (inputPath === '~') {
    return workspaceRoot;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(workspaceRoot, inputPath.slice(2));
  }
  return inputPath;
}

function createConcurrencyLimiter(maximumConcurrency: number) {
  let activeOperations = 0;
  const pendingOperations: Array<() => void> = [];

  async function acquire(): Promise<void> {
    if (activeOperations < maximumConcurrency) {
      activeOperations += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      pendingOperations.push(resolve);
    });
  }

  function release(): void {
    const nextOperation = pendingOperations.shift();
    if (nextOperation) {
      nextOperation();
      return;
    }

    activeOperations = Math.max(0, activeOperations - 1);
  }

  return { acquire, release };
}

function mapFileSystemError(
  error: unknown,
  messages: Partial<Record<string, { message: string; statusCode: number }>>,
): never {
  const errorCode = readErrorCode(error);
  const mappedError = errorCode ? messages[errorCode] : undefined;
  if (mappedError) {
    throw createFileTreeError(mappedError.message, mappedError.statusCode, errorCode ?? 'FILE_TREE_ERROR');
  }

  throw error;
}

function createGitignoreEntryFilter(
  projectRoot: string,
  gitignoreContent: string,
): FileTreeEntryFilter {
  const gitignore = ignore().add(gitignoreContent);

  return (entryPath, isDirectory) => {
    if (!includeEntryByHardExclusions(entryPath, isDirectory)) return false;

    const relativePath = path.relative(projectRoot, entryPath).split(path.sep).join('/');
    const matchPath = isDirectory ? `${relativePath}/` : relativePath;
    return !gitignore.ignores(matchPath);
  };
}

/**
 * Creates File Tree workflows for the module composition root and route tests.
 * Every filesystem, project, workspace, environment, and logging dependency is
 * required explicitly so this service has no machine-wide production defaults.
 */
export function createFileTreeService(dependencies: FileTreeServiceDependencies): FileTreeServices {
  const fileSystem = dependencies.fileSystem;
  const concurrencyLimit = Number.isFinite(dependencies.fileSystemConcurrency)
    && dependencies.fileSystemConcurrency > 0
    ? Math.floor(dependencies.fileSystemConcurrency)
    : 1;
  const { acquire, release } = createConcurrencyLimiter(concurrencyLimit);

  async function resolveProjectRoot(projectId: string): Promise<string> {
    const projectRoot = await dependencies.projects.getProjectPathById(projectId);
    if (!projectRoot) {
      throw createFileTreeError('Project not found', 404, 'PROJECT_NOT_FOUND');
    }
    return projectRoot;
  }

  /**
   * Streams one directory and keeps only the entries the tree will show.
   *
   * Entries are filtered and charged against the shared budget one at a time,
   * so a pathologically large directory stops the walk at the cap instead of
   * being read into memory in full first.
   */
  async function collectVisibleEntries(
    directoryPath: string,
    includeEntry: FileTreeEntryFilter,
    remainingEntries: { value: number },
  ): Promise<FileTreeDirectoryEntry[]> {
    const visibleEntries: FileTreeDirectoryEntry[] = [];

    await acquire();
    try {
      // A neighbouring branch can run out of the shared budget while we wait for a slot.
      if (remainingEntries.value < 0) return [];
      for await (const entry of fileSystem.openDirectory(directoryPath)) {
        if (remainingEntries.value < 0) return [];
        const isDirectory = entry.isDirectory();
        if (!includeEntry(path.join(directoryPath, entry.name), isDirectory)) {
          continue;
        }

        // Charged after visibility filtering so ignored entries never consume
        // the budget. Every recursive branch shares one counter, so the cap
        // applies to the whole tree rather than per directory.
        if (remainingEntries.value === 0) {
          remainingEntries.value = -1;
          throw createFileTreeError(
            `Project file tree exceeds the ${MAXIMUM_FILE_TREE_ENTRIES.toLocaleString()} entry limit. Choose a narrower project directory or add ignore rules.`,
            413,
            'FILE_TREE_TOO_LARGE',
          );
        }
        remainingEntries.value -= 1;
        visibleEntries.push(entry);
      }
    } catch (error) {
      // The entry cap is a caller-visible outcome, not an unreadable directory.
      if (error instanceof AppError) {
        throw error;
      }
      const errorCode = readErrorCode(error);
      if (errorCode !== 'EACCES' && errorCode !== 'EPERM') {
        dependencies.logger.error(`Error reading directory "${directoryPath}"`, error);
      }
      return [];
    } finally {
      release();
    }

    return visibleEntries;
  }

  function makeNode(itemPath: string, isDirectory: boolean, namesOnly = false): FileTreeNode {
    const node: FileTreeNode = { name: path.basename(itemPath), path: itemPath, type: isDirectory ? 'directory' : 'file' };
    if (namesOnly) return node;
    return { ...node, size: 0, modified: null, permissions: '000', permissionsRwx: '---------' };
  }

  async function populateMetadata(item: FileTreeNode, cancelled: () => boolean): Promise<void> {
    try {
      await acquire();
      try {
        if (cancelled()) return;
        const stats = await fileSystem.lstat(item.path);
        const ownerPermissions = (stats.mode >> 6) & 7;
        const groupPermissions = (stats.mode >> 3) & 7;
        const otherPermissions = stats.mode & 7;

        item.size = stats.size;
        item.modified = stats.mtime.toISOString();
        item.permissions = `${ownerPermissions}${groupPermissions}${otherPermissions}`;
        item.permissionsRwx = permissionBitsToRwx(ownerPermissions)
          + permissionBitsToRwx(groupPermissions)
          + permissionBitsToRwx(otherPermissions);
        if (stats.isSymbolicLink()) {
          item.isSymlink = true;
        }
      } finally {
        release();
      }
    } catch {
      // Metadata failures should not hide an otherwise readable tree entry.
    }
  }

  function compareNodes(left: FileTreeNode, right: FileTreeNode): number {
    if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
    return left.name.localeCompare(right.name);
  }

  async function buildFileTree(
    directoryPath: string,
    maximumDepth: number,
    currentDepth = 0,
    includeEntry: FileTreeEntryFilter = includeEntryByFallbackDirectoryNames,
    remainingEntries = { value: MAXIMUM_FILE_TREE_ENTRIES },
  ): Promise<FileTreeNode[]> {
    const visibleEntries = await collectVisibleEntries(directoryPath, includeEntry, remainingEntries);

    const items = await Promise.all(visibleEntries.map(async (entry): Promise<FileTreeNode> => {
      const itemPath = path.join(directoryPath, entry.name);
      const item = makeNode(itemPath, entry.isDirectory());
      await populateMetadata(item, () => remainingEntries.value < 0);

      // Skip recursing into pseudo-filesystems and other system-critical
      // directories (e.g. /proc, /sys) — they're never valid project roots,
      // and /proc in particular can contain thousands of virtual entries
      // that make traversal from a broad root (e.g. "/") pathologically slow.
      const isForbiddenSystemDir = FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(itemPath));

      if (remainingEntries.value >= 0 && entry.isDirectory() && !item.isSymlink && currentDepth < maximumDepth && !isForbiddenSystemDir) {
        item.children = await buildFileTree(
          itemPath,
          maximumDepth,
          currentDepth + 1,
          includeEntry,
          remainingEntries,
        );
      }

      return item;
    }));

    return items.sort(compareNodes);
  }

  /**
   * Resolves a directory the browser may list.
   *
   * The read-only roots (the system temp directory and the Claude projects
   * directory, see `READ_ONLY_ROOTS` in shared/utils) are browsable but never
   * writable, so they are checked before the workspace policy rejects them.
   * `createWorkspaceFolder` deliberately does not do this, which is what keeps
   * them read-only.
   */
  async function resolveBrowsablePath(targetPath: string): Promise<string> {
    const readOnlyPath = await dependencies.workspace.resolveReadOnlyRootPath(targetPath);
    if (readOnlyPath) {
      return readOnlyPath;
    }

    const validation = await dependencies.workspace.validatePath(targetPath);
    if (!validation.valid) {
      throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
    }

    return validation.resolvedPath || targetPath;
  }

  async function resolveRealProjectRoot(projectRoot: string): Promise<string> {
    try {
      return normalizeProjectPath(await fileSystem.realpath(projectRoot));
    } catch {
      return normalizeProjectPath(path.resolve(projectRoot));
    }
  }

  /**
   * Verifies lexical project-root containment first, then resolves `realpath`
   * on the target (when `followLeaf` is true) or its deepest existing ancestor
   * so symlinks — including dangling symlinks — cannot escape `projectRoot`.
   */
  async function resolveSafePathInsideProject(
    projectRoot: string,
    targetPath: string,
    options: { followLeaf?: boolean } = {},
  ): Promise<string> {
    const followLeaf = options.followLeaf ?? true;
    const lexicalPath = resolvePathInsideProject(projectRoot, targetPath);
    const normalizedLexicalRoot = path.resolve(projectRoot);
    const realProjectRoot = await resolveRealProjectRoot(projectRoot);

    let probePath = followLeaf ? lexicalPath : path.dirname(lexicalPath);
    while (true) {
      try {
        const realProbe = normalizeProjectPath(await fileSystem.realpath(probePath));
        const remainder = path.relative(probePath, lexicalPath);
        const canonicalTarget = normalizeProjectPath(path.resolve(realProbe, remainder));
        const withinRoot = canonicalTarget === realProjectRoot
          || canonicalTarget.startsWith(`${realProjectRoot}${path.sep}`);
        if (!withinRoot) {
          throw createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
        }
        return lexicalPath;
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        const code = readErrorCode(error);
        if (code === 'ELOOP') {
          throw createFileTreeError('Too many symbolic links in path', 400, 'SYMLINK_LOOP');
        }
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          break;
        }
        // Distinguish a genuinely missing path from a dangling symlink whose
        // target does not exist yet (writing to which would create an outside file).
        try {
          const linkStats = await fileSystem.lstat(probePath);
          if (linkStats.isSymbolicLink()) {
            throw createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
          }
        } catch (lstatError) {
          if (lstatError instanceof AppError) {
            throw lstatError;
          }
        }
        if (probePath === normalizedLexicalRoot || path.dirname(probePath) === probePath) {
          break;
        }
        probePath = path.dirname(probePath);
      }
    }

    return lexicalPath;
  }

  /**
   * Resolves a path the viewer is allowed to read.
   *
   * A file reference in a transcript is normally inside the project, but a
   * background command's log lives in the system temp directory and a
   * background agent's output file is a link from there into the Claude
   * projects directory, and the transcript quotes those paths verbatim. Those
   * resolve through the read-only root policy instead of the project root.
   *
   * The agent may also point at a file in another folder of the workspace, the
   * same tree `browseWorkspace` lists, so anything under the workspace root is
   * readable too. Symlinks are resolved before that comparison. The writing
   * endpoints keep using `resolveSafePathInsideProject` alone, so nothing outside
   * the project can be changed.
   */
  async function resolveReadablePath(projectRoot: string, targetPath: string): Promise<string> {
    if (path.isAbsolute(targetPath)) {
      const readOnlyPath = await dependencies.workspace.resolveReadOnlyRootPath(targetPath);
      if (readOnlyPath) {
        return readOnlyPath;
      }

      const workspacePath = await resolvePathUnderRoots(
        targetPath,
        dependencies.workspace.allowedRoots ?? [dependencies.workspace.rootPath],
      );
      if (workspacePath) {
        return workspacePath;
      }
    }

    return resolveSafePathInsideProject(projectRoot, targetPath);
  }

  async function projectListing(projectId: string, respectGitignore = false) {
    const projectRoot = await resolveProjectRoot(projectId);
    try {
      await fileSystem.access(projectRoot);
    } catch {
      throw createFileTreeError(`Project path not found: ${projectRoot}`, 404, 'PROJECT_PATH_NOT_FOUND');
    }

    let includeEntry = includeEntryByFallbackDirectoryNames;
    if (respectGitignore) {
      try {
        const content = await fileSystem.readTextFile(path.join(projectRoot, '.gitignore'));
        includeEntry = createGitignoreEntryFilter(projectRoot, content);
      } catch (error) {
        if (readErrorCode(error) !== 'ENOENT') {
          dependencies.logger.error(`Error reading .gitignore in "${projectRoot}"`, error);
        }
      }
    }
    return { projectRoot, includeEntry };
  }

  // Opening one folder must respect the same exclusions as walking there from the root.
  // Never follow a directory link, even when its destination is another folder inside the project.
  async function resolveVisibleDirectory(root: string, requested: string, visible: FileTreeEntryFilter) {
    if (requested === '.') return root;
    const directory = resolvePathInsideProject(root, requested);
    const relative = path.relative(root, directory);
    let ancestor = root;
    for (const part of relative.split(path.sep)) {
      ancestor = path.join(ancestor, part);
      if (!visible(ancestor, true) || FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(ancestor))) {
        throw createFileTreeError('Directory excluded from project listing', 403, 'DIRECTORY_EXCLUDED');
      }
    }
    try {
      const [realRoot, realPath] = await Promise.all([fileSystem.realpath(root), fileSystem.realpath(directory)]);
      if (path.relative(realRoot, realPath) !== relative) {
        throw createFileTreeError('Directory links cannot be expanded', 403, 'DIRECTORY_LINK');
      }
      const stats = await fileSystem.lstat(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw createFileTreeError('Directory not accessible', 404, 'DIRECTORY_NOT_ACCESSIBLE');
    }
    return directory;
  }

  async function searchPaths(
    root: string, visible: FileTreeEntryFilter, query: string, namesOnly: boolean, signal: AbortSignal,
  ): Promise<{ nodes: FileTreeNode[]; truncated: boolean }> {
    const needle = query.toLowerCase();
    const nodes: FileTreeNode[] = [];
    const byPath = new Map<string, FileTreeNode>();
    // Keep ancestor folders once per match set. The tree is constructed only for the paths returned.
    function add(itemPath: string, directory: boolean): FileTreeNode {
      const known = byPath.get(itemPath);
      if (known) return known;
      const item = makeNode(itemPath, directory, namesOnly);
      byPath.set(itemPath, item);
      if (directory) item.children = [];
      const parent = path.dirname(itemPath);
      if (parent === root) nodes.push(item);
      else add(parent, true).children!.push(item);
      return item;
    }

    // Breadth first, so an empty picker query finds nearby files without opening every folder.
    const queue = [{ directory: root, depth: 0 }];
    let scanned = 0;
    let matches = 0;
    let truncated = false;
    async function scan({ directory, depth }: (typeof queue)[number]) {
      await acquire();
      try {
        if (truncated || signal.aborted) return;
        for await (const entry of fileSystem.openDirectory(directory)) {
          if (truncated || signal.aborted) return;
          if (++scanned > MAXIMUM_SCANNED_ENTRIES) {
            truncated = true;
            return;
          }
          const folder = entry.isDirectory();
          const itemPath = path.join(directory, entry.name);
          if (!visible(itemPath, folder)) continue;
          if (folder && depth < TREE_DEPTH && !FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(itemPath))) {
            if (queue.length >= MAXIMUM_SEARCH_DIRECTORIES) {
              truncated = true;
              return;
            }
            queue.push({ directory: itemPath, depth: depth + 1 });
          }
          if (folder && namesOnly) continue;
          // A picker can match a relative path. The path was constructed below this
          // very root, so avoid normalizing both paths again for every candidate.
          const candidate = namesOnly && needle
            ? itemPath.slice(root.endsWith(path.sep) ? root.length : root.length + 1).split(path.sep).join('/')
            : entry.name;
          if (!needle || candidate.toLowerCase().includes(needle)) {
            if (++matches > MAXIMUM_MATCHES) {
              truncated = true;
              return;
            }
            add(itemPath, folder);
          }
        }
      } catch (error) {
        if (!['EACCES', 'EPERM', 'ENOENT'].includes(readErrorCode(error) ?? '')) {
          dependencies.logger.error('Could not search project directory', error);
          truncated = true;
        }
      } finally {
        release();
      }
    }

    for (let cursor = 0; cursor < queue.length && !truncated;) {
      signal.throwIfAborted();
      const batch = queue.slice(cursor, cursor + Math.min(concurrencyLimit, 16));
      cursor += batch.length;
      await Promise.all(batch.map(scan));
    }
    signal.throwIfAborted();
    if (!namesOnly) await Promise.all(Array.from(byPath.values(), item => populateMetadata(item, () => signal.aborted)));
    nodes.sort(compareNodes);
    for (const node of byPath.values()) node.children?.sort(compareNodes);
    return { nodes, truncated };
  }

  async function cleanupTemporaryFiles(files: FileTreeUploadedFile[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      try {
        await fileSystem.unlink(file.temporaryPath);
      } catch {
        // A successfully moved file no longer has a temporary source to clean.
      }
    }));
  }

  return {
    async browseWorkspace(inputPath) {
      const requestedPath = inputPath
        ? expandWorkspacePath(dependencies.workspace.rootPath, inputPath)
        : dependencies.workspace.rootPath;
      const targetPath = path.resolve(requestedPath);
      const resolvedPath = await resolveBrowsablePath(targetPath);

      try {
        await fileSystem.access(resolvedPath);
        const stats = await fileSystem.stat(resolvedPath);
        if (!stats.isDirectory()) {
          throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw createFileTreeError('Directory not accessible', 404, 'DIRECTORY_NOT_ACCESSIBLE');
      }

      // The project chooser needs immediate directory names, never file metadata or grandchildren.
      const entries = await collectVisibleEntries(resolvedPath, (itemPath, isDirectory) =>
        isDirectory && includeEntryByFallbackDirectoryNames(itemPath, true), { value: MAXIMUM_FILE_TREE_ENTRIES });
      const directories = entries
        .map((item) => ({ path: path.join(resolvedPath, item.name), name: item.name, type: 'directory' as const }))
        .sort((left, right) => {
          const leftHidden = left.name.startsWith('.');
          const rightHidden = right.name.startsWith('.');
          if (leftHidden && !rightHidden) return 1;
          if (!leftHidden && rightHidden) return -1;
          return left.name.localeCompare(right.name);
        });

      let resolvedWorkspaceRoot = dependencies.workspace.rootPath;
      try {
        resolvedWorkspaceRoot = await fileSystem.realpath(dependencies.workspace.rootPath);
      } catch {
        // The configured workspace root remains the comparison fallback.
      }

      const suggestions = resolvedPath === resolvedWorkspaceRoot
        ? [
            ...directories.filter((directory) => COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
            ...directories.filter((directory) => !COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
          ]
        : directories;

      const roots = dependencies.workspace.getRootShortcuts?.();
      return roots && roots.length > 0
        ? { path: resolvedPath, suggestions, roots }
        : { path: resolvedPath, suggestions };
    },

    async createWorkspaceFolder(folderPath) {
      const expandedPath = expandWorkspacePath(dependencies.workspace.rootPath, folderPath);
      const resolvedInput = path.resolve(expandedPath);
      const validation = await dependencies.workspace.validatePath(resolvedInput);
      if (!validation.valid) {
        throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
      }

      const targetPath = validation.resolvedPath || resolvedInput;
      try {
        await fileSystem.access(path.dirname(targetPath));
      } catch {
        throw createFileTreeError('Parent directory does not exist', 404, 'PARENT_DIRECTORY_NOT_FOUND');
      }

      try {
        await fileSystem.access(targetPath);
        throw createFileTreeError('Folder already exists', 409, 'FOLDER_ALREADY_EXISTS');
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.makeDirectory(targetPath, false);
      } catch (error) {
        mapFileSystemError(error, {
          EEXIST: { message: 'Folder already exists', statusCode: 409 },
        });
      }

      return { success: true, path: targetPath };
    },

    async readTextFile(projectId, filePath) {
      const projectRoot = await resolveProjectRoot(projectId);
      const resolvedPath = await resolveReadablePath(projectRoot, filePath);
      try {
        const content = await fileSystem.readTextFile(resolvedPath);
        return { content, path: resolvedPath };
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Path is a directory, not a file', statusCode: 400 },
        });
      }
    },

    async openFile(projectId, filePath) {
      const projectRoot = await resolveProjectRoot(projectId);
      const generated = filePath.startsWith('/mnt/data/');
      const resolvedPath = generated
        ? await resolvePathUnderRoots(filePath, ['/mnt/data'])
        : await resolveReadablePath(projectRoot, filePath);
      if (!resolvedPath) throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      try {
        await fileSystem.access(resolvedPath);
      } catch {
        throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      }

      return {
        contentType: dependencies.resolveMimeType(resolvedPath),
        stream: fileSystem.createReadStream(resolvedPath),
      };
    },

    async resolveContentFile(projectId, filePath) {
      const projectRoot = await resolveProjectRoot(projectId);
      const generated = filePath.startsWith('/mnt/data/');
      const resolvedPath = generated
        ? await resolvePathUnderRoots(filePath, ['/mnt/data'])
        : await resolveReadablePath(projectRoot, filePath);
      if (!resolvedPath) throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      let stats;
      try {
        stats = await fileSystem.stat(resolvedPath);
      } catch {
        throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      }
      if (stats.isDirectory()) {
        throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
      }
      return {
        contentType: dependencies.resolveMimeType(resolvedPath),
        filePath: resolvedPath,
        size: stats.size,
        mtimeMs: stats.mtime.getTime(),
      };
    },

    async saveTextFile(projectId, filePath, content) {
      const projectRoot = await resolveProjectRoot(projectId);
      const resolvedPath = await resolveSafePathInsideProject(projectRoot, filePath);
      try {
        await fileSystem.writeTextFile(resolvedPath, content);
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
        });
      }

      return { success: true, path: resolvedPath, message: 'File saved successfully' };
    },

    async listProjectFiles(projectId, options) {
      const { projectRoot, includeEntry } = await projectListing(projectId, options?.respectGitignore);
      if (options?.directory === undefined) {
        return buildFileTree(projectRoot, TREE_DEPTH, 0, includeEntry);
      }
      const directory = await resolveVisibleDirectory(projectRoot, options.directory, includeEntry);
      return buildFileTree(directory, 0, 0, includeEntry);
    },

    async findProjectFiles(projectId, { respectGitignore, query, namesOnly, signal }) {
      const { projectRoot, includeEntry } = await projectListing(projectId, respectGitignore);
      return searchPaths(path.resolve(projectRoot), includeEntry, query, namesOnly, signal);
    },

    async createEntry(input) {
      validateFilename(input.name);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const targetPath = input.parentPath
        ? path.join(input.parentPath, input.name)
        : input.name;
      const resolvedPath = await resolveSafePathInsideProject(projectRoot, targetPath);

      try {
        await fileSystem.access(resolvedPath);
        throw createFileTreeError(
          `${input.type === 'file' ? 'File' : 'Directory'} already exists`,
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        if (input.type === 'directory') {
          await fileSystem.makeDirectory(resolvedPath, false);
        } else {
          const parentDirectory = path.dirname(resolvedPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }
          await fileSystem.writeTextFile(resolvedPath, '');
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'Parent directory not found', statusCode: 404 },
        });
      }

      return {
        success: true,
        path: resolvedPath,
        name: input.name,
        type: input.type,
        message: `${input.type === 'file' ? 'File' : 'Directory'} created successfully`,
      };
    },

    async renameEntry(input) {
      validateFilename(input.newName);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedOldPath = await resolveSafePathInsideProject(projectRoot, input.oldPath, {
        followLeaf: false,
      });

      try {
        await fileSystem.lstat(resolvedOldPath);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      const resolvedNewPath = path.join(path.dirname(resolvedOldPath), input.newName);
      await resolveSafePathInsideProject(projectRoot, resolvedNewPath);
      try {
        await fileSystem.lstat(resolvedNewPath);
        throw createFileTreeError(
          'A file or directory with this name already exists',
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.rename(resolvedOldPath, resolvedNewPath);
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EXDEV: { message: 'Cannot move across different filesystems', statusCode: 400 },
        });
      }

      return {
        success: true,
        oldPath: resolvedOldPath,
        newPath: resolvedNewPath,
        newName: input.newName,
        message: 'Renamed successfully',
      };
    },

    async deleteEntry(input) {
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedPath = await resolveSafePathInsideProject(projectRoot, input.targetPath, {
        followLeaf: false,
      });
      if (resolvedPath === path.resolve(projectRoot)) {
        throw createFileTreeError('Cannot delete project root directory', 403, 'PROJECT_ROOT_DELETE_FORBIDDEN');
      }
      let stats;
      try {
        stats = await fileSystem.lstat(resolvedPath);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      const isDirectory = stats.isDirectory() && !stats.isSymbolicLink();
      try {
        if (isDirectory) {
          await fileSystem.removeDirectory(resolvedPath);
        } else {
          await fileSystem.unlink(resolvedPath);
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          ENOTEMPTY: { message: 'Directory is not empty', statusCode: 400 },
        });
      }

      const entryType = isDirectory ? 'directory' as const : 'file' as const;
      return {
        success: true,
        path: resolvedPath,
        type: entryType,
        message: 'Deleted successfully',
      };
    },

    async storeUploadedFiles(input) {
      if (input.files.length === 0) {
        throw createFileTreeError('No files provided', 400, 'UPLOAD_FILES_REQUIRED');
      }

      try {
        const projectRoot = await resolveProjectRoot(input.projectId);
        const resolvedTargetDirectory = !input.targetPath
          || input.targetPath === '.'
          || input.targetPath === './'
          ? path.resolve(projectRoot)
          : await resolveSafePathInsideProject(projectRoot, input.targetPath);

        try {
          await fileSystem.access(resolvedTargetDirectory);
        } catch {
          await fileSystem.makeDirectory(resolvedTargetDirectory, true);
        }

        const uploadedFiles: Array<{ name: string; path: string; size: number; mimeType: string }> = [];
        for (let fileIndex = 0; fileIndex < input.files.length; fileIndex += 1) {
          const file = input.files[fileIndex];
          const fileName = input.relativePaths[fileIndex] || file.originalName;
          const destinationPath = path.join(resolvedTargetDirectory, fileName);

          try {
            await resolveSafePathInsideProject(projectRoot, destinationPath);
          } catch (error) {
            if (error instanceof AppError && error.statusCode === 403) {
              await cleanupTemporaryFiles([file]);
              continue;
            }
            throw error;
          }

          const parentDirectory = path.dirname(destinationPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }

          await fileSystem.copyFile(file.temporaryPath, destinationPath);
          await fileSystem.unlink(file.temporaryPath);
          uploadedFiles.push({
            name: fileName,
            path: destinationPath,
            size: file.size,
            mimeType: file.mimeType,
          });
        }

        return {
          success: true,
          files: uploadedFiles,
          uploadedCount: uploadedFiles.length,
          requestedFileCount: input.requestedFileCount,
          targetPath: resolvedTargetDirectory,
          message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`,
        };
      } catch (error) {
        await cleanupTemporaryFiles(input.files);
        if (readErrorCode(error) === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        if (error instanceof AppError) throw error;
        dependencies.logger.error(`Error uploading files: ${readErrorMessage(error)}`, error);
        throw error;
      }
    },
  };
}
