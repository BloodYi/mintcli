import path from 'path';

import { readErrorMessage } from '@/shared/utils.js';

type AgentGithubDependencies = {
  fileSystem: typeof import('node:fs/promises');
  homeDirectory(): string;
  spawnProcess: (
    ...args: Parameters<typeof import('cross-spawn')>
  ) => ReturnType<typeof import('cross-spawn')>;
  GithubClient: typeof import('@octokit/rest').Octokit;
};

type BranchAndPullRequestInput = {
  /** A GitHub token, or empty when the user has none. */
  token: string | null;
  /** The repository the request named; without it the project's own remote is used. */
  githubUrl?: unknown;
  projectPath: string;
  /** What the agent was asked to do: names the branch and describes the pull request when nothing better is known. */
  message: string;
  branchName?: unknown;
  createBranch: boolean;
  createPR: boolean;
};

/**
 * Normalize GitHub URLs for comparison
 */
function normalizeGitHubUrl(url: string): string {
  // Remove .git suffix
  let normalized = url.replace(/\.git$/, '');
  // Convert SSH to HTTPS format for comparison
  normalized = normalized.replace(/^git@github\.com:/, 'https://github.com/');
  // Remove trailing slash
  normalized = normalized.replace(/\/$/, '');
  return normalized.toLowerCase();
}

/**
 * Parse GitHub URL to extract owner and repo
 */
function parseGitHubUrl(url: string): { owner: string; repo: string } {
  // Handle HTTPS URLs: https://github.com/owner/repo or https://github.com/owner/repo.git
  // Handle SSH URLs: git@github.com:owner/repo or git@github.com:owner/repo.git
  const match = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (!match) {
    throw new Error('Invalid GitHub URL format');
  }
  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/, '')
  };
}

/**
 * Auto-generate a branch name from a message
 */
function autogenerateBranchName(message: string): string {
  // Convert to lowercase, replace spaces/special chars with hyphens
  let branchName = message
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special characters
    .replace(/\s+/g, '-') // Replace spaces with hyphens
    .replace(/-+/g, '-') // Replace multiple hyphens with single
    .replace(/^-|-$/g, ''); // Remove leading/trailing hyphens

  // Ensure non-empty fallback
  if (!branchName) {
    branchName = 'task';
  }

  // Generate timestamp suffix (last 6 chars of base36 timestamp)
  const timestamp = Date.now().toString(36).slice(-6);
  const suffix = `-${timestamp}`;

  // Limit length to ensure total length including suffix fits within 50 characters
  const maxBaseLength = 50 - suffix.length;
  if (branchName.length > maxBaseLength) {
    branchName = branchName.substring(0, maxBaseLength);
  }

  // Remove any trailing hyphen after truncation and ensure no leading hyphen
  branchName = branchName.replace(/-$/, '').replace(/^-+/, '');

  // If still empty or starts with hyphen after cleanup, use fallback
  if (!branchName || branchName.startsWith('-')) {
    branchName = 'task';
  }

  // Combine base name with timestamp suffix
  branchName = `${branchName}${suffix}`;

  // Final validation: ensure it matches safe pattern
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(branchName)) {
    // Fallback to deterministic safe name
    return `branch-${timestamp}`;
  }

  return branchName;
}

function validateBranchName(branchName: string): { valid: boolean; error?: string } {
  if (!branchName || branchName.trim() === '') {
    return { valid: false, error: 'Branch name cannot be empty' };
  }

  // Git branch name rules (including leading '-' option-injection guard)
  const invalidPatterns = [
    { pattern: /^-/, message: 'Branch name cannot start with a hyphen' },
    { pattern: /^\./, message: 'Branch name cannot start with a dot' },
    { pattern: /\.$/, message: 'Branch name cannot end with a dot' },
    { pattern: /\.\./, message: 'Branch name cannot contain consecutive dots (..)' },
    { pattern: /\s/, message: 'Branch name cannot contain spaces' },
    { pattern: /[~^:?*\[\\]/, message: 'Branch name cannot contain special characters: ~ ^ : ? * [ \\' },
    { pattern: /@{/, message: 'Branch name cannot contain @{' },
    { pattern: /\/$/, message: 'Branch name cannot end with a slash' },
    { pattern: /^\//, message: 'Branch name cannot start with a slash' },
    { pattern: /\/\//, message: 'Branch name cannot contain consecutive slashes' },
    { pattern: /\.lock$/, message: 'Branch name cannot end with .lock' }
  ];

  for (const { pattern, message } of invalidPatterns) {
    if (pattern.test(branchName)) {
      return { valid: false, error: message };
    }
  }

  // Check for ASCII control characters
  if (/[\x00-\x1F\x7F]/.test(branchName)) {
    return { valid: false, error: 'Branch name cannot contain control characters' };
  }

  return { valid: true };
}

/**
 * Creates what an agent run needs from Git and GitHub: cloning the repository it
 * works on, putting its result on a branch and into a pull request, and removing
 * the clone afterwards. Used by agent.routes.ts.
 */
export function createAgentGithubService(dependencies: AgentGithubDependencies) {
  const fs = dependencies.fileSystem;
  const os = { homedir: dependencies.homeDirectory };
  const spawn = dependencies.spawnProcess;
  const Octokit = dependencies.GithubClient;

  /**
   * Get the remote URL of a git repository
   */
  async function getGitRemoteUrl(repoPath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const gitProcess = spawn('git', ['config', '--get', 'remote.origin.url'], {
        cwd: repoPath,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';

      gitProcess.stdout?.on('data', (data: Buffer | string) => {
        stdout += data.toString();
      });

      gitProcess.stderr?.on('data', (data: Buffer | string) => {
        stderr += data.toString();
      });

      gitProcess.on('close', (code: number | null) => {
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(new Error(`Failed to get git remote: ${stderr}`));
        }
      });

      gitProcess.on('error', (error: Error) => {
        reject(new Error(`Failed to execute git: ${error.message}`));
      });
    });
  }

  /**
   * Get recent commit messages from a repository
   */
  async function getCommitMessages(projectPath: string, limit = 5): Promise<string[]> {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 50) : 5;
    return new Promise((resolve, reject) => {
      const gitProcess = spawn('git', ['log', `-${safeLimit}`, '--pretty=format:%s'], {
        cwd: projectPath,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';

      gitProcess.stdout?.on('data', (data: Buffer | string) => {
        stdout += data.toString();
      });

      gitProcess.stderr?.on('data', (data: Buffer | string) => {
        stderr += data.toString();
      });

      gitProcess.on('close', (code: number | null) => {
        if (code === 0) {
          const messages = stdout.trim().split('\n').filter((msg) => msg.length > 0);
          resolve(messages);
        } else {
          reject(new Error(`Failed to get commit messages: ${stderr}`));
        }
      });

      gitProcess.on('error', (error: Error) => {
        reject(new Error(`Failed to execute git: ${error.message}`));
      });
    });
  }

  /**
   * Create a pull request on GitHub
   */
  async function createGitHubPR(
    octokit: InstanceType<AgentGithubDependencies['GithubClient']>,
    owner: string,
    repo: string,
    branchName: string,
    title: string,
    body: string,
    baseBranch = 'main',
  ): Promise<{ number: number; url: string }> {
    const { data: pr } = await octokit.pulls.create({
      owner,
      repo,
      title,
      head: branchName,
      base: baseBranch,
      body
    });

    console.log(`✅ Created pull request #${pr.number}: ${pr.html_url}`);

    return {
      number: pr.number,
      url: pr.html_url
    };
  }

  /**
   * Clone a GitHub repository to a directory
   */
  async function cloneGitHubRepo(
    githubUrl: string,
    githubToken: string | null = null,
    projectPath: string,
  ): Promise<{ path: string; created: boolean }> {
    return new Promise(async (resolve, reject) => {
      try {
        // Validate the host before using credentials or invoking Git.
        let parsedGithubUrl: URL;
        try {
          parsedGithubUrl = new URL(githubUrl);
        } catch {
          throw new Error('Invalid GitHub URL');
        }
        if (
          parsedGithubUrl.protocol !== 'https:'
          || parsedGithubUrl.hostname !== 'github.com'
          || parsedGithubUrl.username
          || parsedGithubUrl.password
        ) {
          throw new Error('Invalid GitHub URL');
        }
        const cloneUrl = parsedGithubUrl.toString();

        const cloneDir = path.resolve(projectPath);

        // Check if directory already exists
        try {
          await fs.access(cloneDir);
          // Directory exists - check if it's a git repo with the same URL
          try {
            const existingUrl = await getGitRemoteUrl(cloneDir);
            const normalizedExisting = normalizeGitHubUrl(existingUrl);
            const normalizedRequested = normalizeGitHubUrl(cloneUrl);

            if (normalizedExisting === normalizedRequested) {
              console.log('✅ Repository already exists at path with correct URL');
              return resolve({ path: cloneDir, created: false });
            } else {
              throw new Error(`Directory ${cloneDir} already exists with a different repository (${existingUrl}). Expected: ${githubUrl}`);
            }
          } catch {
            throw new Error(`Directory ${cloneDir} already exists but is not a valid git repository or git command failed`);
          }
        } catch (accessError) {
          if (accessError instanceof Error && accessError.message.startsWith('Directory ')) {
            throw accessError;
          }
          // Directory doesn't exist - proceed with clone
        }

        // Ensure parent directory exists
        await fs.mkdir(path.dirname(cloneDir), { recursive: true });

        console.log('🔄 Cloning repository:', githubUrl);
        console.log('📁 Destination:', cloneDir);

        // Execute git clone. The host was validated above; the helper is
        // still scoped to github.com over https so the token can answer no
        // other challenge (a redirect, say).
        const gitEnvironment = githubToken ? {
          ...process.env,
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'credential.helper',
          GIT_CONFIG_VALUE_0: '',
          GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
          GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$MINTCLI_GITHUB_TOKEN"; }; f',
          MINTCLI_GITHUB_TOKEN: githubToken,
          GIT_TERMINAL_PROMPT: '0'
        } : process.env;
        const gitProcess = spawn('git', ['clone', '--depth', '1', '--', cloneUrl, cloneDir], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: gitEnvironment
        });

        let stderr = '';

        gitProcess.stdout?.on('data', () => {
          // Drain stdout pipe so clone never stalls.
        });

        gitProcess.stderr?.on('data', (data: Buffer | string) => {
          stderr += data.toString();
          console.log('Git stderr:', data.toString());
        });

        gitProcess.on('close', (code: number | null) => {
          if (code === 0) {
            console.log('✅ Repository cloned successfully');
            resolve({ path: cloneDir, created: true });
          } else {
            console.error('❌ Git clone failed:', stderr);
            reject(new Error(`Git clone failed: ${stderr}`));
          }
        });

        gitProcess.on('error', (error: Error) => {
          reject(new Error(`Failed to execute git: ${error.message}`));
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Clean up a temporary project directory and its Claude session
   */
  async function cleanupProject(projectPath: string, sessionId: string | null = null): Promise<void> {
    try {
      const externalProjectsRoot = await fs.realpath(
        path.join(os.homedir(), '.claude', 'external-projects')
      );
      const canonicalProjectPath = await fs.realpath(projectPath);
      const relativeProjectPath = path.relative(externalProjectsRoot, canonicalProjectPath);
      const isContained = relativeProjectPath !== ''
        && relativeProjectPath !== '..'
        && !relativeProjectPath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativeProjectPath);

      if (!isContained) {
        console.warn('⚠️ Refusing to clean up non-external project:', projectPath);
        return;
      }

      console.log('🧹 Cleaning up project:', projectPath);
      await fs.rm(canonicalProjectPath, { recursive: true, force: true });
      console.log('✅ Project cleaned up');

      // Also clean up the Claude session directory if sessionId provided (strictly validate containment)
      if (sessionId && /^[a-zA-Z0-9_.-]+$/.test(sessionId) && sessionId !== '.' && sessionId !== '..') {
        try {
          const sessionsRoot = path.resolve(os.homedir(), '.claude', 'sessions');
          const sessionPath = path.resolve(sessionsRoot, sessionId);
          if (sessionPath.startsWith(`${sessionsRoot}${path.sep}`)) {
            console.log('🧹 Cleaning up session directory:', sessionPath);
            await fs.rm(sessionPath, { recursive: true, force: true });
            console.log('✅ Session directory cleaned up');
          }
        } catch (error) {
          console.error('⚠️ Failed to clean up session directory:', readErrorMessage(error));
        }
      }
    } catch (error) {
      console.error('❌ Failed to clean up project:', error);
    }
  }

  /**
   * Puts what a run changed on a branch of its GitHub repository, opens a pull
   * request for it, or both. Throws when any step fails, so a caller never
   * reports half of it as done.
   */
  async function createBranchAndPullRequest(
    { token, githubUrl, projectPath, message, branchName, createBranch, createPR }: BranchAndPullRequestInput,
  ): Promise<{ branchInfo: Record<string, unknown> | null; prInfo: Record<string, unknown> | null }> {
    let branchInfo: Record<string, unknown> | null = null;
    let prInfo: Record<string, unknown> | null = null;

    if (!token) {
      throw new Error('GitHub token required for branch/PR creation. Please configure a GitHub token in settings.');
    }

    // Initialize Octokit
    const octokit = new Octokit({ auth: token });

    // Get GitHub URL - either from parameter or from git remote
    let repoUrl: string = githubUrl ? String(githubUrl) : '';
    if (!repoUrl) {
      console.log('🔍 Getting GitHub URL from git remote...');
      try {
        repoUrl = await getGitRemoteUrl(projectPath);
        if (!repoUrl.includes('github.com')) {
          throw new Error('Project does not have a GitHub remote configured');
        }
        console.log(`✅ Found GitHub remote: ${repoUrl}`);
      } catch (error) {
        throw new Error(`Failed to get GitHub remote URL: ${readErrorMessage(error)}`);
      }
    }

    // Parse GitHub URL to get owner and repo
    const { owner, repo } = parseGitHubUrl(repoUrl);
    console.log(`📦 Repository: ${owner}/${repo}`);

    // Use provided branch name or auto-generate from message
    const finalBranchName = branchName ? String(branchName) : autogenerateBranchName(message);
    if (branchName) {
      console.log(`🌿 Using provided branch name: ${finalBranchName}`);

      // Validate custom branch name
      const validation = validateBranchName(finalBranchName);
      if (!validation.valid) {
        throw new Error(`Invalid branch name: ${validation.error}`);
      }
    } else {
      console.log(`🌿 Auto-generated branch name: ${finalBranchName}`);
    }

    if (createBranch) {
      // Create and checkout the new branch locally
      console.log('🔄 Creating local branch...');
      const checkoutProcess = spawn('git', ['checkout', '-b', finalBranchName], {
        cwd: projectPath,
        stdio: 'pipe'
      });

      await new Promise<void>((resolve, reject) => {
        let stderr = '';
        checkoutProcess.stderr?.on('data', (data: Buffer | string) => { stderr += data.toString(); });
        checkoutProcess.on('close', (code: number | null) => {
          if (code === 0) {
            console.log(`✅ Created and checked out local branch '${finalBranchName}'`);
            resolve();
          } else {
            // Branch might already exist locally, try to checkout
            if (stderr.includes('already exists')) {
              console.log(`ℹ️ Branch '${finalBranchName}' already exists locally, checking out...`);
              const checkoutExisting = spawn('git', ['checkout', finalBranchName, '--'], {
                cwd: projectPath,
                stdio: 'pipe'
              });
              checkoutExisting.on('close', (checkoutCode: number | null) => {
                if (checkoutCode === 0) {
                  console.log(`✅ Checked out existing branch '${finalBranchName}'`);
                  resolve();
                } else {
                  reject(new Error(`Failed to checkout existing branch: ${stderr}`));
                }
              });
            } else {
              reject(new Error(`Failed to create branch: ${stderr}`));
            }
          }
        });
      });

      // Push the branch to remote
      console.log('🔄 Pushing branch to remote...');
      const pushProcess = spawn('git', ['push', '-u', '--', 'origin', finalBranchName], {
        cwd: projectPath,
        stdio: 'pipe'
      });

      await new Promise<void>((resolve, reject) => {
        let stderr = '';
        pushProcess.stdout?.on('data', () => undefined);
        pushProcess.stderr?.on('data', (data: Buffer | string) => { stderr += data.toString(); });
        pushProcess.on('close', (code: number | null) => {
          if (code === 0) {
            console.log(`✅ Pushed branch '${finalBranchName}' to remote`);
            resolve();
          } else {
            if (stderr.includes('already exists') || stderr.includes('up-to-date')) {
              console.log(`ℹ️ Branch '${finalBranchName}' already exists on remote, using existing branch`);
              resolve();
            } else {
              reject(new Error(`Failed to push branch: ${stderr}`));
            }
          }
        });
      });

      branchInfo = {
        name: finalBranchName,
        url: `https://github.com/${owner}/${repo}/tree/${finalBranchName}`
      };
    }

    if (createPR) {
      console.log('🔄 Generating PR title and description...');
      const commitMessages = await getCommitMessages(projectPath, 5);

      const prTitle = commitMessages.length > 0 ? commitMessages[0] : message;

      let prBody = '## Changes\n\n';
      if (commitMessages.length > 0) {
        prBody += commitMessages.map((msg) => `- ${msg}`).join('\n');
      } else {
        prBody += `Agent task: ${message}`;
      }
      prBody += '\n\n---\n*This pull request was automatically created by the mintcli agent.*';

      console.log(`📝 PR Title: ${prTitle}`);

      console.log('🔄 Creating pull request...');
      prInfo = await createGitHubPR(octokit, owner, repo, finalBranchName, prTitle, prBody, 'main');
    }

    return { branchInfo, prInfo };
  }

  return { cloneGitHubRepo, cleanupProject, createBranchAndPullRequest };
}
