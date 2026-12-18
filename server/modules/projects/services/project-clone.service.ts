import { access, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { githubTokensDb } from '@/modules/database/index.js';
import { createProject } from '@/modules/projects/services/project-management.service.js';
import type { WorkspacePathValidationResult } from '@/shared/types.js';
import { AppError, validateWorkspacePath } from '@/shared/utils.js';

type CloneProjectInput = {
  workspacePath: string;
  githubUrl?: string;
  githubUrls?: string[];
  githubTokenId?: number | null;
  newGithubToken?: string | null;
  userId: number | string;
};

type CloneTarget = {
  url: string;
  repoName: string;
  clonePath: string;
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
 * The only origin the credential helper answers for. The token is a GitHub
 * token; a helper that answered every challenge would hand it to whatever
 * host the clone URL names — and over plain http, in the clear.
 */
const GITHUB_TOKEN_CREDENTIAL_SCOPE = 'credential.https://github.com.helper';

/**
 * Builds the environment the clone runs in. The token never goes into the
 * clone URL: git echoes that URL on stderr (which is the SSE progress stream),
 * it sits in the process argv (readable through /proc) and it is written to the
 * cloned repo's `.git/config` as the remote. Instead env-only config points git
 * at a credential helper that reads the token from its own environment, so no
 * channel git exposes carries it. The empty first helper entry clears any
 * helper configured on the machine so a credential stored there cannot shadow
 * the one the user selected; the helper itself is scoped to github.com over
 * https, so a clone from any other host gets no credential at all.
 */
function buildGitCloneEnvironment(githubToken: string | null): NodeJS.ProcessEnv {
  if (!githubToken) {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  }

  return {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: GITHUB_TOKEN_CREDENTIAL_SCOPE,
    GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$CLOUDCLI_GITHUB_TOKEN"; }; f',
    CLOUDCLI_GITHUB_TOKEN: githubToken,
    GIT_TERMINAL_PROMPT: '0',
  };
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

function normalizeGithubUrls(input: CloneProjectInput): string[] {
  if (Array.isArray(input.githubUrls)) {
    return input.githubUrls.map((url) => url.trim()).filter((url) => url.length > 0);
  }

  const singleUrl = typeof input.githubUrl === 'string' ? input.githubUrl.trim() : '';
  return singleUrl ? [singleUrl] : [];
}

function validateGithubUrl(normalizedGithubUrl: string): void {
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
}

function extractRepoName(normalizedGithubUrl: string): string {
  const sanitizedGithubUrl = normalizedGithubUrl.replace(/\/+$/, '').replace(/\.git$/, '');
  return sanitizedGithubUrl.split(/[/:]/).pop() || 'repository';
}

function runGitCloneProcess(
  target: CloneTarget,
  environment: NodeJS.ProcessEnv,
  dependencies: CloneProjectDependencies,
  onProgress: (message: string) => void,
  onProcessStarted: (gitProcess: GitCloneProcess) => void,
): Promise<void> {
  const gitProcess = dependencies.spawnGitClone(target.url, target.clonePath, environment);
  onProcessStarted(gitProcess);

  let lastError = '';

  // `git clone --progress` writes every byte of its progress to stderr. Git
  // was handed a credential-free URL, so each chunk is forwarded as it arrives.
  gitProcess.stdout?.on('data', (data: Buffer | string) => {
    const message = data.toString().trim();
    if (message) {
      onProgress(message);
    }
  });

  gitProcess.stderr?.on('data', (data: Buffer | string) => {
    const message = data.toString().trim();
    if (message) {
      lastError = message;
      onProgress(message);
    }
  });

  return new Promise<void>((resolve, reject) => {
    gitProcess.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new AppError(resolveCloneFailureMessage(lastError), {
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
}

/** Used by project-clone.routes to clone one or more GitHub repositories into a workspace and register the project. */
export async function startCloneProject(
  input: CloneProjectInput,
  handlers: CloneProjectEventHandlers,
  dependencyOverrides: Partial<CloneProjectDependencies> = {},
): Promise<CloneProjectOperation> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const normalizedWorkspacePath = input.workspacePath.trim();
  const normalizedGithubUrls = normalizeGithubUrls(input);

  if (!normalizedWorkspacePath) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'WORKSPACE_PATH_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalizedGithubUrls.length === 0) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'GITHUB_URL_REQUIRED',
      statusCode: 400,
    });
  }

  for (const url of normalizedGithubUrls) {
    validateGithubUrl(url);
  }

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

    const token = await dependencies.getGithubTokenById(input.githubTokenId, numericUserId);
    if (!token) {
      throw new AppError('GitHub token not found', {
        code: 'GITHUB_TOKEN_NOT_FOUND',
        statusCode: 404,
      });
    }

    githubToken = token.github_token;
  } else if (input.newGithubToken && input.newGithubToken.trim().length > 0) {
    githubToken = input.newGithubToken.trim();
  }

  const seenRepoNames = new Set<string>();
  const cloneTargets: CloneTarget[] = [];

  for (const url of normalizedGithubUrls) {
    const repoName = extractRepoName(url);
    const repoKey = repoName.toLowerCase();
    if (seenRepoNames.has(repoKey)) {
      throw new AppError(
        `Duplicate repository name "${repoName}". Each repository in a workspace must have a unique name.`,
        {
          code: 'DUPLICATE_CLONE_TARGET',
          statusCode: 400,
        },
      );
    }
    seenRepoNames.add(repoKey);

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

    cloneTargets.push({ url, repoName, clonePath });
  }

  const gitEnvironment = buildGitCloneEnvironment(githubToken);
  const isMultiRepo = cloneTargets.length > 1;
  let activeGitProcess: GitCloneProcess | null = null;
  let cancelled = false;

  const waitForCompletion = (async () => {
    const clonedPaths: string[] = [];

    for (let index = 0; index < cloneTargets.length; index += 1) {
      const target = cloneTargets[index]!;
      if (cancelled) {
        throw new AppError('Git clone cancelled', {
          code: 'GIT_CLONE_FAILED',
          statusCode: 500,
        });
      }

      if (await dependencies.pathExists(target.clonePath)) {
        for (const clonedPath of clonedPaths) {
          try {
            await dependencies.removePath(clonedPath);
          } catch (cleanupError) {
            dependencies.logError('Failed to clean up after clone failure:', cleanupError);
          }
        }
        throw new AppError(
          `Directory "${target.repoName}" already exists. Please choose a different location or remove the existing directory.`,
          {
            code: 'CLONE_TARGET_ALREADY_EXISTS',
            statusCode: 409,
          },
        );
      }

      const progressPrefix = isMultiRepo ? `[${index + 1}/${cloneTargets.length}] ` : '';
      handlers.onProgress(`${progressPrefix}Cloning into '${target.repoName}'...`);

      try {
        await runGitCloneProcess(
          target,
          gitEnvironment,
          dependencies,
          (message) => handlers.onProgress(`${progressPrefix}${message}`),
          (gitProcess) => {
            activeGitProcess = gitProcess;
            if (cancelled) {
              gitProcess.kill();
            }
          },
        );
        activeGitProcess = null;
        clonedPaths.push(target.clonePath);
      } catch (error) {
        activeGitProcess = null;
        // Clean up the failed directory and any repositories cloned earlier in the same batch.
        const pathsToClean = [...clonedPaths, target.clonePath];
        for (const targetPath of pathsToClean) {
          try {
            await dependencies.removePath(targetPath);
          } catch (cleanupError) {
            dependencies.logError('Failed to clean up after clone failure:', cleanupError);
          }
        }
        throw error;
      }
    }

    // Single-repo clones register the cloned directory itself (existing behavior);
    // multi-repo clones register the parent workspace so all repos are visible in one session.
    const registeredPath = isMultiRepo ? absolutePath : cloneTargets[0]!.clonePath;
    const registeredName = isMultiRepo
      ? path.basename(absolutePath) || 'workspace'
      : cloneTargets[0]!.repoName;

    try {
      const createdProject = await dependencies.registerProject(registeredPath, registeredName);
      handlers.onComplete({
        project: createdProject.project,
        message: isMultiRepo
          ? `${cloneTargets.length} repositories cloned successfully`
          : 'Repository cloned successfully',
      });
    } catch (error) {
      throw new AppError(`Clone succeeded but failed to add project: ${resolveErrorMessage(error)}`, {
        code: 'CLONE_PROJECT_REGISTRATION_FAILED',
        statusCode: 500,
      });
    }
  })();

  return {
    waitForCompletion,
    cancel: () => {
      cancelled = true;
      activeGitProcess?.kill();
    },
  };
}
