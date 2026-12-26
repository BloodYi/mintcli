import path from 'path';

import type { Router } from 'express';

import { textGenerationService } from '@/modules/text-generation/index.js';
import { readErrorMessage } from '@/shared/utils.js';

import type { createCommitMessageService } from './commit-message.service.js';
import type { createGitRepositoryService } from './git-repository.service.js';

/** Registers the route that suggests a commit message for the chosen files. Used by git.routes.ts. */
export function registerCommitMessageRoute(
  router: Router,
  git: ReturnType<typeof createGitRepositoryService>,
  { generateCommitMessageWithAI }: ReturnType<typeof createCommitMessageService>,
): void {
  const { fs, spawnAsync, getActualProjectPath, validateGitRepository, getRepositoryRootPath, resolveRepositoryFilePath } = git;

  // Generate commit message based on staged changes using AI
  router.post('/generate-commit-message', async (req, res) => {
    const { project, files, provider = 'claude' } = req.body;

    if (!project || !files || files.length === 0) {
      return res.status(400).json({ error: 'Project id and files are required' });
    }

    const lightTextEnabled = textGenerationService.isTaskEnabled('commitMessage');

    // Validate provider (keep strict validation unless lightweight text generation handles it)
    if (!lightTextEnabled && !['claude', 'cursor'].includes(provider)) {
      return res.status(400).json({ error: 'provider must be "claude" or "cursor"' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      const repositoryRootPath = await getRepositoryRootPath(projectPath);

      // Get diff for selected files
      let diffContext = '';
      for (const file of files) {
        try {
          const { repositoryRelativeFilePath } = await resolveRepositoryFilePath(projectPath, file);
          const { stdout } = await spawnAsync(
            'git', ['diff', 'HEAD', '--', repositoryRelativeFilePath],
            { cwd: repositoryRootPath }
          );
          if (stdout) {
            diffContext += `\n--- ${repositoryRelativeFilePath} ---\n${stdout}`;
          }
        } catch (error) {
          console.error(`Error getting diff for ${file}:`, error);
        }
      }

      // If no diff found, might be untracked files
      if (!diffContext.trim()) {
        // Try to get content of untracked files
        for (const file of files) {
          try {
            const { repositoryRelativeFilePath } = await resolveRepositoryFilePath(projectPath, file);
            const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
            const stats = await fs.stat(filePath);

            if (!stats.isDirectory()) {
              const content = await fs.readFile(filePath, 'utf-8');
              diffContext += `\n--- ${repositoryRelativeFilePath} (new file) ---\n${content.substring(0, 1000)}\n`;
            } else {
              diffContext += `\n--- ${repositoryRelativeFilePath} (new directory) ---\n`;
            }
          } catch (error) {
            console.error(`Error reading file ${file}:`, error);
          }
        }
      }

      // Prefer fast lightweight text generation when configured, with automatic fallback to coding agent.
      if (lightTextEnabled) {
        try {
          const lightResult = await textGenerationService.generateCommitMessage(files, diffContext);
          if (lightResult?.message) {
            return res.json({ message: lightResult.message, source: 'light_text_gen', model: lightResult.model });
          }
        } catch (lightError) {
          console.warn('[Git] Lightweight commit message generation failed, falling back to agent:', lightError);
        }
      }

      const fallbackProvider = ['claude', 'cursor'].includes(provider) ? provider : 'claude';
      // Generate commit message using AI
      const message = await generateCommitMessageWithAI(files, diffContext, fallbackProvider, projectPath);

      res.json({ message, source: fallbackProvider });
    } catch (error) {
      console.error('Generate commit message error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

}
