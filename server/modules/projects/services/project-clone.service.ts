import { access, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { githubTokensDb, gitlabTokensDb } from '@/modules/database/index.js';
import { createGitPlatform, detectGitPlatform } from '@/modules/git/index.js';
import type { GitPlatformId } from '@/modules/git/index.js';
import { createProject } from '@/modules/projects/services/project-management.service.js';
import type { WorkspacePathValidationResult } from '@/shared/types.js';
import { AppError, validateWorkspacePath } from '@/shared/utils.js';

type CloneProjectInput = {
  workspacePath: string;
  // Historically a GitHub URL; any git repository URL is accepted now. The
  // field name stays because clients and persisted requests carry it.
  githubUrl: string;
  githubTokenId?: number | null;
  newGithubToken?: string | null;
  /** Overrides platform detection; a self-hosted host without "gitlab" in it needs this. */
  platform?: GitPlatformId | null;
  userId: number | string;
};

type CloneCompletePayload = {
  project: Record<string, unknown>;
  message: string;
};

type CloneProjectEventHandlers = {
  onProgress: (message: string) => void;
  onComplete: (payload: CloneCompletePayload) => void;
};

type GitCloneProcess = {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): void;
  kill(): void;
};

type CloneProjectDependencies = {
  validatePath: (requestedPath: string) => Promise<WorkspacePathValidationResult>;
  ensureDirectory: (directoryPath: string) => Promise<void>;
  pathExists: (targetPath: string) => Promise<boolean>;
  removePath: (targetPath: string) => Promise<void>;
  getGithubTokenById: (
    tokenId: number,
    userId: number,
  ) => Promise<{ github_token: string } | null>;
  getGitlabTokenById: (
    tokenId: number,
    userId: number,
  ) => Promise<{ gitlab_token: string } | null>;
  spawnGitClone: (
    cloneUrl: string,
    clonePath: string,
    environment: NodeJS.ProcessEnv,
  ) => GitCloneProcess;
  registerProject: (projectPath: string, customName: string) => Promise<{ project: Record<string, unknown> }>;
  logError: (message: string, error: unknown) => void;
};

export type CloneProjectOperation = {
  waitForCompletion: Promise<void>;
  cancel: () => void;
};

async function defaultPathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

/**
 * Builds the environment the clone runs in, per the detected platform. The
 * token never goes into the clone URL: git echoes that URL on stderr (which is
 * the SSE progress stream), it sits in the process argv (readable through
 * /proc) and it is written to the cloned repo's `.git/config` as the remote.
 * Instead env-only config points git at a credential helper that reads the
 * token from its own environment, scoped to the platform's host over https.
 */
function buildCloneEnvironment(platformId: GitPlatformId, token: string | null, repoUrl: string): NodeJS.ProcessEnv {
  return createGitPlatform(platformId).buildCloneEnvironment(token, repoUrl);
}

function resolveCloneFailureMessage(lastError: string): string {
  if (lastError.includes('Authentication failed') || lastError.includes('could not read Username')) {
    return 'Authentication failed. Please check your credentials.';
  }

  if (lastError.includes('Repository not found')) {
    return 'Repository not found. Please check the URL and ensure you have access.';
  }

  if (lastError.includes('already exists')) {
    return 'Directory already exists';
  }

  return lastError || 'Git clone failed';
}

function resolveErrorMessage(error: unknown): string {
  if (error instanceof AppError) {
    return error.message;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return 'Unexpected error';
}

const defaultDependencies: CloneProjectDependencies = {
  validatePath: validateWorkspacePath,
  ensureDirectory: async (directoryPath: string): Promise<void> => {
    await mkdir(directoryPath, { recursive: true });
  },
  pathExists: defaultPathExists,
  removePath: async (targetPath: string): Promise<void> => {
    await rm(targetPath, { recursive: true, force: true });
  },
  getGithubTokenById: async (
    tokenId: number,
    userId: number,
  ): Promise<{ github_token: string } | null> => {
    const tokenRow = githubTokensDb.getGithubTokenById(userId, tokenId) as
      | { github_token: string }
      | null;
    return tokenRow;
  },
  getGitlabTokenById: async (
    tokenId: number,
    userId: number,
  ): Promise<{ gitlab_token: string } | null> => {
    const tokenRow = gitlabTokensDb.getGitlabTokenById(userId, tokenId) as
      | { gitlab_token: string }
      | null;
    return tokenRow;
  },
  spawnGitClone: (
    cloneUrl: string,
    clonePath: string,
    environment: NodeJS.ProcessEnv,
  ): GitCloneProcess =>
    spawn('git', ['clone', '--progress', '--', cloneUrl, clonePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: environment,
    }) as unknown as GitCloneProcess,
  registerProject: async (
    projectPath: string,
    customName: string,
  ): Promise<{ project: Record<string, unknown> }> =>
    createProject({
      projectPath,
      customName,
    }) as Promise<{ project: Record<string, unknown> }>,
  logError: (message: string, error: unknown): void => {
    console.error(message, error);
  },
};

/**
 * Whether a clone URL embeds a credential: any password, or a username on an
 * http(s) URL. An SSH URL's `git@` is a login name, not a secret.
 */
function carriesCredentials(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // scp-like `git@github.com:org/repo.git` and bare paths are not URLs;
    // an scp-like user is an SSH login, which is not a credential.
    return false;
  }
  if (parsed.password) {
    return true;
  }
  return Boolean(parsed.username) && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

function isParsableUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * The platform a clone runs against: an explicit request field wins (a
 * self-hosted host without "gitlab" in its name cannot be detected), and
 * otherwise the URL's host decides — unknown hosts keep the historic
 * all-URLs-are-GitHub behaviour.
 */
function resolvePlatformId(
  explicitPlatform: GitPlatformId | null | undefined,
  repoUrl: string,
): GitPlatformId {
  return explicitPlatform ?? detectGitPlatform(repoUrl);
}

export async function startCloneProject(
  input: CloneProjectInput,
  handlers: CloneProjectEventHandlers,
  dependencyOverrides: Partial<CloneProjectDependencies> = {},
): Promise<CloneProjectOperation> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const normalizedWorkspacePath = input.workspacePath.trim();
  const normalizedGithubUrl = input.githubUrl.trim();

  if (!normalizedWorkspacePath) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'WORKSPACE_PATH_REQUIRED',
      statusCode: 400,
    });
  }

  if (!normalizedGithubUrl) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'GITHUB_URL_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalizedGithubUrl.startsWith('-')) {
    throw new AppError('Invalid githubUrl', {
      code: 'INVALID_GITHUB_URL',
      statusCode: 400,
    });
  }

  // An http(s) string the URL parser rejects (a bad port, a space in the
  // host) is one curl rejects too — but only after git has carried it, and
  // any credential in it, on its command line.
  if (/^https?:/i.test(normalizedGithubUrl) && !isParsableUrl(normalizedGithubUrl)) {
    throw new AppError('Invalid githubUrl', {
      code: 'INVALID_GITHUB_URL',
      statusCode: 400,
    });
  }

  if (carriesCredentials(normalizedGithubUrl)) {
    // The token field is the only way in: a credential in the URL would ride
    // git's argv, its stderr and the clone's `.git/config`.
    throw new AppError('Put the token in the token field, not in the URL', {
      code: 'GITHUB_URL_CARRIES_CREDENTIALS',
      statusCode: 400,
    });
  }

  const platformId = resolvePlatformId(input.platform, normalizedGithubUrl);

  const pathValidation = await dependencies.validatePath(normalizedWorkspacePath);
  if (!pathValidation.valid || !pathValidation.resolvedPath) {
    throw new AppError(pathValidation.error || 'Invalid workspace path', {
      code: 'INVALID_PROJECT_PATH',
      statusCode: 400,
    });
  }

  const absolutePath = pathValidation.resolvedPath;
  await dependencies.ensureDirectory(absolutePath);

  let githubToken: string | null = null;
  if (typeof input.githubTokenId === 'number') {
    const numericUserId =
      typeof input.userId === 'number' ? input.userId : Number.parseInt(String(input.userId), 10);
    if (Number.isNaN(numericUserId)) {
      throw new AppError('Authenticated user is required', {
        code: 'AUTHENTICATION_REQUIRED',
        statusCode: 401,
      });
    }

    // The platform decides which credential namespace the id names: a
    // GitLab token id must never answer with a GitHub token or vice versa.
    if (platformId === 'gitlab') {
      githubToken =
        (await dependencies.getGitlabTokenById(input.githubTokenId, numericUserId))?.gitlab_token ?? null;
    } else {
      githubToken =
        (await dependencies.getGithubTokenById(input.githubTokenId, numericUserId))?.github_token ?? null;
    }
    if (!githubToken) {
      throw new AppError('GitHub token not found', {
        code: 'GITHUB_TOKEN_NOT_FOUND',
        statusCode: 404,
      });
    }
  } else if (input.newGithubToken && input.newGithubToken.trim().length > 0) {
    githubToken = input.newGithubToken.trim();
  }

  const sanitizedGithubUrl = normalizedGithubUrl.replace(/\/+$/, '').replace(/\.git$/, '');
  const repoName = sanitizedGithubUrl.split('/').pop() || 'repository';
  const clonePath = path.join(absolutePath, repoName);

  if (await dependencies.pathExists(clonePath)) {
    throw new AppError(
      `Directory "${repoName}" already exists. Please choose a different location or remove the existing directory.`,
      {
        code: 'CLONE_TARGET_ALREADY_EXISTS',
        statusCode: 409,
      },
    );
  }

  handlers.onProgress(`Cloning into '${repoName}'...`);
  const gitProcess = dependencies.spawnGitClone(
    normalizedGithubUrl,
    clonePath,
    buildCloneEnvironment(platformId, githubToken, normalizedGithubUrl),
  );
  let lastError = '';

  // `git clone --progress` writes every byte of its progress to stderr. Git
  // was handed a credential-free URL, so each chunk is forwarded as it arrives.
  gitProcess.stdout?.on('data', (data: Buffer | string) => {
    const message = data.toString().trim();
    if (message) {
      handlers.onProgress(message);
    }
  });

  gitProcess.stderr?.on('data', (data: Buffer | string) => {
    const message = data.toString().trim();
    if (message) {
      lastError = message;
      handlers.onProgress(message);
    }
  });

  const waitForCompletion = new Promise<void>((resolve, reject) => {
    gitProcess.on('close', async (code) => {
      if (code === 0) {
        try {
          const createdProject = await dependencies.registerProject(clonePath, repoName);
          handlers.onComplete({
            project: createdProject.project,
            message: 'Repository cloned successfully',
          });
          resolve();
        } catch (error) {
          reject(
            new AppError(`Clone succeeded but failed to add project: ${resolveErrorMessage(error)}`, {
              code: 'CLONE_PROJECT_REGISTRATION_FAILED',
              statusCode: 500,
            }),
          );
        }
        return;
      }

      const errorMessage = resolveCloneFailureMessage(lastError);

      try {
        await dependencies.removePath(clonePath);
      } catch (cleanupError) {
        dependencies.logError('Failed to clean up after clone failure:', cleanupError);
      }

      reject(
        new AppError(errorMessage, {
          code: 'GIT_CLONE_FAILED',
          statusCode: 500,
        }),
      );
    });

    gitProcess.on('error', (error) => {
      if (error.code === 'ENOENT') {
        reject(
          new AppError('Git is not installed or not in PATH', {
            code: 'GIT_NOT_FOUND',
            statusCode: 500,
          }),
        );
        return;
      }

      reject(
        new AppError(error.message, {
          code: 'GIT_EXECUTION_FAILED',
          statusCode: 500,
        }),
      );
    });
  });

  return {
    waitForCompletion,
    cancel: () => {
      gitProcess.kill();
    },
  };
}
