import { resolveAntigravityExecutable } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import {
  parseAntigravityModelRows,
  runAntigravityModelsCommand,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import type { CliVersionProbe, IProviderAuth, ProviderAuthStatus } from '@/shared/index.js';
import { probeCliVersion } from '@/shared/index.js';

const INELIGIBLE_ACCOUNT_PATTERN = /account ineligible|not eligible for antigravity|eligibility check failed/i;

/** Used by AntigravityProvider to report whether the CLI is installed and its account usable. */
export class AntigravityProviderAuth implements IProviderAuth {
  /** Used by the auth status below and the CLI update service to read the installed version. */
  checkInstalled(): CliVersionProbe {
    return probeCliVersion(resolveAntigravityExecutable());
  }

  /**
   * Returns Antigravity CLI installation and login status. The CLI has no
   * status command, so the check is whether `agy models` lists models, which it
   * only does for a signed-in, eligible account. It does not name the account.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const error = installed ? await this.readLoginProblem() : 'Antigravity CLI is not installed';
    return {
      installed,
      provider: 'antigravity',
      installedVersion,
      authenticated: !error,
      email: null,
      method: error ? null : 'agy',
      error: error ?? undefined,
    };
  }

  /** Why the account cannot be used, or null when it can. */
  private async readLoginProblem(): Promise<string | null> {
    const { exitCode, stdout, stderr, error } = await runAntigravityModelsCommand();
    if (INELIGIBLE_ACCOUNT_PATTERN.test(`${stdout}\n${stderr}`)) {
      return 'Antigravity account is not eligible. Verify the account in Antigravity and retry.';
    }
    if (error) {
      return error.code === 'ETIMEDOUT'
        ? 'Antigravity did not answer in time. Retry the status check.'
        : `Antigravity CLI could not be started: ${error.message}`;
    }
    return exitCode === 0 && parseAntigravityModelRows(stdout).length > 0
      ? null
      : 'Antigravity CLI is not authenticated';
  }
}
