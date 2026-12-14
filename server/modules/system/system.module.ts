import os from 'node:os';

import spawn from 'cross-spawn';
import type { Router } from 'express';

import { buildRemoteCredentialEnvironment } from '@/modules/forges/index.js';

import { createSystemRouter } from './system.routes.js';
import { createSystemUpdateService } from './system.service.js';

type SystemModuleOptions = {
  appRoot: string;
  installMode: 'git' | 'npm';
  isPlatform: boolean;
};

function runShellCommand(
  command: string,
  workingDirectory: string,
  environment: NodeJS.ProcessEnv,
  onOutput: (output: string) => void,
  onErrorOutput: (errorOutput: string) => void,
): Promise<{ exitCode: number | null; output: string; errorOutput: string }> {
  return new Promise((resolve, reject) => {
    const childProcess = spawn('sh', ['-c', command], {
      cwd: workingDirectory,
      env: environment,
    });
    let output = '';
    let errorOutput = '';

    childProcess.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      output += text;
      onOutput(text);
    });
    childProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      errorOutput += text;
      onErrorOutput(text);
    });
    childProcess.once('error', reject);
    childProcess.once('close', (exitCode) => {
      resolve({ exitCode, output, errorOutput });
    });
  });
}

/** Runs a read-only git query in `workingDirectory`; null when git fails or prints nothing. */
function queryGit(args: string[], workingDirectory: string): Promise<string | null> {
  return new Promise((resolve) => {
    const childProcess = spawn('git', args, {
      cwd: workingDirectory,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';

    childProcess.stdout?.on('data', (data: Buffer) => {
      output += data.toString();
    });
    childProcess.once('error', () => resolve(null));
    childProcess.once('close', (exitCode) => {
      resolve(exitCode === 0 && output.trim() ? output.trim() : null);
    });
  });
}

/**
 * The URL the update's `git pull` on `main` talks to: the remote `main`
 * tracks (`origin` when it tracks none), with any `url.<base>.insteadOf`
 * rewrite applied. Git answers without contacting the remote.
 */
async function readUpdateRemoteUrl(workingDirectory: string): Promise<string | null> {
  const remoteName = (await queryGit(['config', '--get', 'branch.main.remote'], workingDirectory)) ?? 'origin';
  return queryGit(['ls-remote', '--get-url', remoteName], workingDirectory);
}

/**
 * Builds the authenticated system router for the server entrypoint using the
 * installation details it already resolves for health and startup metadata.
 */
export function createSystemModule(options: SystemModuleOptions): Router {
  const systemUpdateService = createSystemUpdateService({
    ...options,
    homeDirectory: os.homedir(),
    environment: process.env,
    // The same rule as Source Control and plugins: a stored Forgejo token goes
    // to an https remote on its own instance only; any other remote keeps the
    // server user's credential helpers and SSH keys.
    resolveGitUpdateEnvironment: async (workingDirectory, userId, environment) => {
      const remoteUrl = await readUpdateRemoteUrl(workingDirectory);
      return remoteUrl ? buildRemoteCredentialEnvironment(remoteUrl, userId, environment) : environment;
    },
    runShellCommand,
    logInfo: (message, detail) => console.log(message, detail ?? ''),
    logError: (message, detail) => console.error(message, detail ?? ''),
  });

  return createSystemRouter(systemUpdateService);
}
