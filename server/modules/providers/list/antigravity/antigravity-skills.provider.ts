import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import {
  addUniqueProviderSkillSource,
  findTopmostGitRoot,
} from '@/shared/utils.js';

const getAntigravitySharedSkillsDir = (): string =>
  path.join(os.homedir(), 'antigravity-home', '.gemini', 'config', 'skills');

const getAntigravityBuiltinSkillsDir = (): string =>
  path.join(os.homedir(), 'antigravity-home', '.gemini', 'antigravity-cli', 'builtin', 'skills');

export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    const repoRoot = await findTopmostGitRoot(workspacePath);

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project',
      rootDir: path.join(workspacePath, '.agents', 'skills'),
      commandPrefix: '/',
    });

    if (repoRoot) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'project',
        rootDir: path.join(repoRoot, '.agents', 'skills'),
        commandPrefix: '/',
      });
    }

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: getAntigravitySharedSkillsDir(),
      commandPrefix: '/',
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.gemini', 'config', 'skills'),
      commandPrefix: '/',
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'system',
      rootDir: getAntigravityBuiltinSkillsDir(),
      commandPrefix: '/',
    });

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: getAntigravitySharedSkillsDir(),
      commandPrefix: '/',
    };
  }
}
