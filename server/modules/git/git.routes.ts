import express from 'express';

import type { ProviderRunFunction } from '@/shared/types.js';

import { registerCommitMessageRoute } from './commit-message.routes.js';
import { createCommitMessageService } from './commit-message.service.js';
import { registerGitBranchRoutes } from './git-branches.routes.js';
import { registerGitChangeRoutes } from './git-changes.routes.js';
import { registerGitCheckpointRoutes } from './git-checkpoints.routes.js';
import { registerGitHistoryRoutes } from './git-history.routes.js';
import { registerGitRemoteRoutes } from './git-remote.routes.js';
import { createGitRepositoryService } from './git-repository.service.js';

type GitRouterDependencies = Parameters<typeof createGitRepositoryService>[0] & {
  queryClaude: ProviderRunFunction;
  queryCursor: ProviderRunFunction;
  pushGithub?(userId: number, projectId: string): Promise<unknown | null>;
};

/**
 * Creates Git routes around explicit repository, filesystem, subprocess, and AI
 * adapters. Each group of routes has its own file. Used by git.module.ts.
 */
export function createGitRouter(dependencies: GitRouterDependencies): express.Router {
  const router = express.Router();
  const git = createGitRepositoryService(dependencies);
  registerGitCheckpointRoutes(router, git);
  registerGitChangeRoutes(router, git);
  registerGitBranchRoutes(router, git);
  registerGitHistoryRoutes(router, git);
  registerCommitMessageRoute(router, git, createCommitMessageService(dependencies));
  registerGitRemoteRoutes(router, git, dependencies);
  return router;
}
