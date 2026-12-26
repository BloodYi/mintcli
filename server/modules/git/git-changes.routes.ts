import path from 'path';

import type { Router } from 'express';

import { AppError, readErrorMessage, readQueryString } from '@/shared/utils.js';

import { parseGitStatusOutput } from './git-parsing.service.js';
import { readErrorStderr, stripDiffHeaders, type createGitRepositoryService } from './git-repository.service.js';
import { checkSharedCheckoutGuard } from './shared-checkout-guard.service.js';

/** Registers the routes for the working copy: its status and diffs, staging, committing and discarding. Used by git.routes.ts. */
export function registerGitChangeRoutes(router: Router, git: ReturnType<typeof createGitRepositoryService>): void {
  const { fs, spawnAsync, getActualProjectPath, validateGitRepository, getCurrentBranchName, repositoryHasCommits, getRepositoryRootPath, resolveRepositoryFilePath } = git;

  router.get('/status', async (req, res) => {
    const project = readQueryString(req.query.project);

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);

      // Validate git repository
      await validateGitRepository(projectPath);

      const branch = await getCurrentBranchName(projectPath);
      const hasCommits = await repositoryHasCommits(projectPath);

      const { stdout: statusOutput } = await spawnAsync('git', ['status', '--porcelain=v1', '-z'], { cwd: projectPath });
      const { modified, added, deleted, untracked, staged } = parseGitStatusOutput(statusOutput);

      res.json({
        branch,
        hasCommits,
        modified,
        added,
        deleted,
        untracked,
        staged
      });
    } catch (error) {
      // Case-insensitive so "Not a git repository..." from validateGitRepository
      // matches; `notGitRepository` lets the UI offer a one-click `git init`.
      const isNotGitRepository = error instanceof AppError && error.code === 'NOT_A_GIT_REPOSITORY';
      // A project without a repository is an expected state, not a failure.
      if (!isNotGitRepository) {
        console.error('Git status error:', error);
      }
      res.json({
        error: isNotGitRepository ? 'Not a git repository' : 'Git operation failed',
        details: isNotGitRepository ? error.message : `Failed to get git status: ${readErrorMessage(error)}`,
        notGitRepository: isNotGitRepository
      });
    }
  });

  // Initialize a new git repository in the project directory
  router.post('/init', async (req, res) => {
    const { project } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);

      let isAlreadyRepository = false;
      try {
        await validateGitRepository(projectPath);
        isAlreadyRepository = true;
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'NOT_A_GIT_REPOSITORY') {
          throw error;
        }
        // Not a repository yet — proceed with git init.
      }

      if (isAlreadyRepository) {
        return res.json({ success: true, output: 'Repository already initialized' });
      }

      const { stdout, stderr } = await spawnAsync('git', ['init'], { cwd: projectPath });
      res.json({ success: true, output: stdout.trim() || stderr.trim() });
    } catch (error) {
      console.error('Git init error:', error);
      res.json({ success: false, error: readErrorStderr(error).trim() || readErrorMessage(error) });
    }
  });

  // Get diff for a specific file
  router.get('/diff', async (req, res) => {
    const project = readQueryString(req.query.project);
    const file = readQueryString(req.query.file);

    if (!project || !file) {
      return res.status(400).json({ error: 'Project id and file path are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
    
      // Validate git repository
      await validateGitRepository(projectPath);

      const {
        repositoryRootPath,
        repositoryRelativeFilePath,
      } = await resolveRepositoryFilePath(projectPath, file);

      // Check if file is untracked or deleted
      const { stdout: statusOutput } = await spawnAsync(
        'git',
        ['status', '--porcelain', '--', repositoryRelativeFilePath],
        { cwd: repositoryRootPath },
      );
      const isUntracked = statusOutput.startsWith('??');
      const isDeleted = statusOutput.trim().startsWith('D ') || statusOutput.trim().startsWith(' D');

      let diff;
      if (isUntracked) {
        // For untracked files, show the entire file content as additions
        const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
        const stats = await fs.stat(filePath);

        if (stats.isDirectory()) {
          // For directories, show a simple message
          diff = `Directory: ${repositoryRelativeFilePath}\n(Cannot show diff for directories)`;
        } else {
          const fileContent = await fs.readFile(filePath, 'utf-8');
          const lines = fileContent.split('\n');
          diff = `--- /dev/null\n+++ b/${repositoryRelativeFilePath}\n@@ -0,0 +1,${lines.length} @@\n` +
                 lines.map(line => `+${line}`).join('\n');
        }
      } else if (isDeleted) {
        // For deleted files, show the entire file content from HEAD as deletions
        const { stdout: fileContent } = await spawnAsync(
          'git',
          ['show', `HEAD:${repositoryRelativeFilePath}`],
          { cwd: repositoryRootPath },
        );
        const lines = fileContent.split('\n');
        diff = `--- a/${repositoryRelativeFilePath}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n` +
               lines.map(line => `-${line}`).join('\n');
      } else {
        // Get diff for tracked files
        // First check for unstaged changes (working tree vs index)
        const { stdout: unstagedDiff } = await spawnAsync(
          'git',
          ['diff', '--', repositoryRelativeFilePath],
          { cwd: repositoryRootPath },
        );

        if (unstagedDiff) {
          // Show unstaged changes if they exist
          diff = stripDiffHeaders(unstagedDiff);
        } else {
          // If no unstaged changes, check for staged changes (index vs HEAD)
          const { stdout: stagedDiff } = await spawnAsync(
            'git',
            ['diff', '--cached', '--', repositoryRelativeFilePath],
            { cwd: repositoryRootPath },
          );
          diff = stripDiffHeaders(stagedDiff) || '';
        }
      }

      res.json({ diff });
    } catch (error) {
      console.error('Git diff error:', error);
      res.json({ error: readErrorMessage(error) });
    }
  });

  // Get file content with diff information for CodeEditor
  router.get('/file-with-diff', async (req, res) => {
    const project = readQueryString(req.query.project);
    const file = readQueryString(req.query.file);

    if (!project || !file) {
      return res.status(400).json({ error: 'Project id and file path are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);

      // Validate git repository
      await validateGitRepository(projectPath);

      const {
        repositoryRootPath,
        repositoryRelativeFilePath,
      } = await resolveRepositoryFilePath(projectPath, file);

      // Check file status
      const { stdout: statusOutput } = await spawnAsync(
        'git',
        ['status', '--porcelain', '--', repositoryRelativeFilePath],
        { cwd: repositoryRootPath },
      );
      const isUntracked = statusOutput.startsWith('??');
      const isDeleted = statusOutput.trim().startsWith('D ') || statusOutput.trim().startsWith(' D');

      let currentContent = '';
      let oldContent = '';

      if (isDeleted) {
        // For deleted files, get content from HEAD
        const { stdout: headContent } = await spawnAsync(
          'git',
          ['show', `HEAD:${repositoryRelativeFilePath}`],
          { cwd: repositoryRootPath },
        );
        oldContent = headContent;
        currentContent = headContent; // Show the deleted content in editor
      } else {
        // Get current file content
        const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
        const stats = await fs.stat(filePath);

        if (stats.isDirectory()) {
          // Cannot show content for directories
          return res.status(400).json({ error: 'Cannot show diff for directories' });
        }

        currentContent = await fs.readFile(filePath, 'utf-8');

        if (!isUntracked) {
          // Get the old content from HEAD for tracked files
          try {
            const { stdout: headContent } = await spawnAsync(
              'git',
              ['show', `HEAD:${repositoryRelativeFilePath}`],
              { cwd: repositoryRootPath },
            );
            oldContent = headContent;
          } catch (error) {
            // File might be newly added to git (staged but not committed)
            oldContent = '';
          }
        }
      }

      res.json({
        currentContent,
        oldContent,
        isDeleted,
        isUntracked
      });
    } catch (error) {
      console.error('Git file-with-diff error:', error);
      res.json({ error: readErrorMessage(error) });
    }
  });

  // Create initial commit
  router.post('/initial-commit', async (req, res) => {
    const { project } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);

      // Validate git repository
      await validateGitRepository(projectPath);

      // Check if there are already commits
      try {
        await spawnAsync('git', ['rev-parse', 'HEAD'], { cwd: projectPath });
        return res.status(400).json({ error: 'Repository already has commits. Use regular commit instead.' });
      } catch {
        // No HEAD - this is good, we can create initial commit
      }

      // Add all files
      await spawnAsync('git', ['add', '.'], { cwd: projectPath });

      // Create initial commit
      const { stdout } = await spawnAsync('git', ['commit', '-m', 'Initial commit'], { cwd: projectPath });

      res.json({ success: true, output: stdout, message: 'Initial commit created successfully' });
    } catch (error) {
      console.error('Git initial commit error:', error);
      const message = readErrorMessage(error);

      // Handle the case where there's nothing to commit
      if (message.includes('nothing to commit')) {
        return res.status(400).json({
          error: 'Nothing to commit',
          details: 'No files found in the repository. Add some files first.'
        });
      }

      res.status(500).json({ error: message });
    }
  });

  // Commit changes
  router.post('/commit', async (req, res) => {
    const { project, message, files } = req.body;
  
    if (!project || !message || !files || files.length === 0) {
      return res.status(400).json({ error: 'Project name, commit message, and files are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
    
      // Validate git repository
      await validateGitRepository(projectPath);
      const repositoryRootPath = await getRepositoryRootPath(projectPath);
    
      // Stage selected files
      for (const file of files) {
        const { repositoryRelativeFilePath } = await resolveRepositoryFilePath(projectPath, file);
        await spawnAsync('git', ['add', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
      }

      // Commit with message
      const { stdout } = await spawnAsync('git', ['commit', '-m', message], { cwd: repositoryRootPath });
    
      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git commit error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Stage files (git add). Mirrors what the UI shows as the "Staged" section,
  // so the app's staging state and the real git index never drift apart.
  router.post('/stage', async (req, res) => {
    const { project, files } = req.body;

    if (!project || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Project id and files are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      const repositoryRootPath = await getRepositoryRootPath(projectPath);

      for (const file of files) {
        const { repositoryRelativeFilePath } = await resolveRepositoryFilePath(projectPath, file);
        await spawnAsync('git', ['add', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
      }

      res.json({ success: true });
    } catch (error) {
      console.error('Git stage error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Unstage files (remove from the index, keep the worktree changes)
  router.post('/unstage', async (req, res) => {
    const { project, files } = req.body;

    if (!project || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Project id and files are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      const repositoryRootPath = await getRepositoryRootPath(projectPath);
      const hasCommits = await repositoryHasCommits(projectPath);

      for (const file of files) {
        const { repositoryRelativeFilePath } = await resolveRepositoryFilePath(projectPath, file);
        if (hasCommits) {
          await spawnAsync('git', ['reset', 'HEAD', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
        } else {
          // No HEAD to reset against before the first commit; dropping the
          // index entry is the only way to unstage while keeping the file.
          await spawnAsync('git', ['rm', '--cached', '-r', '--force', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
        }
      }

      res.json({ success: true });
    } catch (error) {
      console.error('Git unstage error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Revert latest local commit (keeps changes staged)
  router.post('/revert-local-commit', async (req, res) => {
    const { project, force = false } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);

      if (!force) {
        const guard = await checkSharedCheckoutGuard(projectPath);
        if (guard.busy) {
          return res.status(409).json({
            error: `当前工作区有正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），请等待结束、新建 Worktree，或确认强制操作。`,
            code: 'SHARED_CHECKOUT_BUSY',
            activeSessions: guard.activeSessions,
          });
        }
      }

      try {
        await spawnAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: projectPath });
      } catch {
        return res.status(400).json({
          error: 'No local commit to revert',
          details: 'This repository has no commit yet.',
        });
      }

      try {
        // Soft reset rewinds one commit while preserving all file changes in the index.
        await spawnAsync('git', ['reset', '--soft', 'HEAD~1'], { cwd: projectPath });
      } catch (error) {
        const errorDetails = `${readErrorStderr(error)} ${readErrorMessage(error)}`;
        const isInitialCommit = errorDetails.includes('HEAD~1') &&
          (errorDetails.includes('unknown revision') || errorDetails.includes('ambiguous argument'));

        if (!isInitialCommit) {
          throw error;
        }

        // Initial commit has no parent; deleting HEAD uncommits it and keeps files staged.
        await spawnAsync('git', ['update-ref', '-d', 'HEAD'], { cwd: projectPath });
      }

      res.json({
        success: true,
        output: 'Latest local commit reverted successfully. Changes were kept staged.',
      });
    } catch (error) {
      console.error('Git revert local commit error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Discard changes for a specific file
  router.post('/discard', async (req, res) => {
    const { project, file, force = false } = req.body;

    if (!project || !file) {
      return res.status(400).json({ error: 'Project id and file path are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      if (!force) {
        const guard = await checkSharedCheckoutGuard(projectPath);
        if (guard.busy) {
          return res.status(409).json({
            error: `当前工作区有正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），丢弃文件修改可能破坏 Agent 的编辑。`,
            code: 'SHARED_CHECKOUT_BUSY',
            activeSessions: guard.activeSessions,
          });
        }
      }
      const {
        repositoryRootPath,
        repositoryRelativeFilePath,
      } = await resolveRepositoryFilePath(projectPath, file);

      // Check file status to determine correct discard command
      const { stdout: statusOutput } = await spawnAsync(
        'git',
        ['status', '--porcelain', '--', repositoryRelativeFilePath],
        { cwd: repositoryRootPath },
      );

      if (!statusOutput.trim()) {
        return res.status(400).json({ error: 'No changes to discard for this file' });
      }

      const status = statusOutput.substring(0, 2);

      if (status === '??') {
        // Untracked file or directory - use lstat so symlinks to external folders are unlinked, not recursively deleted
        const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
        const stats = typeof fs.lstat === 'function' ? await fs.lstat(filePath) : await fs.stat(filePath);

        if (stats.isDirectory() && !stats.isSymbolicLink()) {
          await fs.rm(filePath, { recursive: true, force: true });
        } else {
          await fs.unlink(filePath);
        }
      } else if (status.includes('M') || status.includes('D')) {
        // Modified or deleted file - restore from HEAD
        await spawnAsync('git', ['restore', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
      } else if (status.includes('A')) {
        // Added file - unstage it
        await spawnAsync('git', ['reset', 'HEAD', '--', repositoryRelativeFilePath], { cwd: repositoryRootPath });
      }

      res.json({ success: true, message: `Changes discarded for ${repositoryRelativeFilePath}` });
    } catch (error) {
      console.error('Git discard error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Delete untracked file
  router.post('/delete-untracked', async (req, res) => {
    const { project, file, force = false } = req.body;

    if (!project || !file) {
      return res.status(400).json({ error: 'Project id and file path are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      if (!force) {
        const guard = await checkSharedCheckoutGuard(projectPath);
        if (guard.busy) {
          return res.status(409).json({
            error: `当前工作区有正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），删除未跟踪文件可能干扰 Agent。`,
            code: 'SHARED_CHECKOUT_BUSY',
            activeSessions: guard.activeSessions,
          });
        }
      }
      const {
        repositoryRootPath,
        repositoryRelativeFilePath,
      } = await resolveRepositoryFilePath(projectPath, file);

      // Check if file is actually untracked
      const { stdout: statusOutput } = await spawnAsync(
        'git',
        ['status', '--porcelain', '--', repositoryRelativeFilePath],
        { cwd: repositoryRootPath },
      );

      if (!statusOutput.trim()) {
        return res.status(400).json({ error: 'File is not untracked or does not exist' });
      }

      const status = statusOutput.substring(0, 2);

      if (status !== '??') {
        return res.status(400).json({ error: 'File is not untracked. Use discard for tracked files.' });
      }

      // Delete the untracked file or directory (lstat prevents following symlinks to external directories)
      const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
      const stats = typeof fs.lstat === 'function' ? await fs.lstat(filePath) : await fs.stat(filePath);

      if (stats.isDirectory() && !stats.isSymbolicLink()) {
        // Use rm with recursive option for directories
        await fs.rm(filePath, { recursive: true, force: true });
        res.json({ success: true, message: `Untracked directory ${repositoryRelativeFilePath} deleted successfully` });
      } else {
        await fs.unlink(filePath);
        res.json({ success: true, message: `Untracked file ${repositoryRelativeFilePath} deleted successfully` });
      }
    } catch (error) {
      console.error('Git delete untracked error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

}
