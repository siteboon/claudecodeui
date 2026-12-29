import fsSync from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveKiloCli } from '@/modules/providers/list/kilo/kilo-cli.js';
import {
  getKiloDataDir,
  hasFileCredential,
  listConfiguredProviders,
  readKiloConfigs,
  type KiloCredential,
} from '@/modules/providers/list/kilo/kilo-config.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import {
  getKiloDatabasePath,
  probeCliVersion,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

type KiloCredentialsStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

const KILO_ENV_CREDENTIAL_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
];

/**
 * Whether a configured `apiKey` resolves to a key. Only presence is checked:
 * no key value is read into, logged or returned by this process.
 */
const isCredentialPresent = async (credential: KiloCredential): Promise<boolean> => {
  switch (credential.kind) {
    case 'literal':
      return true;
    case 'env':
      return Boolean(process.env[credential.name]?.trim());
    case 'file':
      return hasFileCredential(credential);
    default:
      return false;
  }
};

export class KiloProviderAuth implements IProviderAuth {
  /**
   * Checks whether the Kilo CLI is available to the server process, and which
   * version it is. The probe runs the resolved install rather than the bare
   * name: the installer's `~/.kilo/bin/kilo` is typically not on a server
   * process's PATH, and only a clean `--version` exit counts as installed.
   */
  checkInstalled(): CliVersionProbe {
    const probe = probeCliVersion(resolveKiloCli()?.command ?? 'kilo');
    return { ...probe, installed: probe.exitCode === 0 };
  }

  /**
   * Returns Kilo CLI installation and credential status.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const credentials = await this.checkCredentials();

    return {
      installed,
      provider: 'kilo',
      installedVersion,
      authenticated: credentials.authenticated,
      email: credentials.email,
      method: credentials.method,
      error: credentials.authenticated ? undefined : credentials.error || 'Not authenticated',
    };
  }

  /**
   * Reads Kilo's auth store, then provider API key environment variables,
   * then provider keys in Kilo's config (v1 `provider` or v2 `providers`),
   * and finally the managed-account grant: `kilo account login` stores the
   * gateway credential in kilo.db's `credential` table (integration_id
   * `kilo`), not in auth.json, so a signed-in gateway is invisible to the
   * file checks. Read-only access; any failure falls through to the next
   * check rather than failing the whole status.
   */
  private async checkCredentials(): Promise<KiloCredentialsStatus> {
    try {
      const authPath = path.join(getKiloDataDir(), 'auth.json');
      const content = await readFile(authPath, 'utf8');
      const auth = readObjectRecord(JSON.parse(content)) ?? {};

      for (const [providerId, providerAuth] of Object.entries(auth)) {
        const providerRecord = readObjectRecord(providerAuth);
        if (!providerRecord) {
          continue;
        }

        const hasCredential = Object.values(providerRecord).some(
          (value) => readOptionalString(value) !== undefined || Boolean(readObjectRecord(value)),
        );
        if (hasCredential) {
          return {
            authenticated: true,
            email: `${providerId} credentials`,
            method: 'credentials_file',
          };
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        return {
          authenticated: false,
          email: null,
          method: null,
          error: error instanceof Error ? error.message : 'Failed to read Kilo auth',
        };
      }
    }

    const envCredential = KILO_ENV_CREDENTIAL_KEYS.find((key) => process.env[key]?.trim());
    if (envCredential) {
      return {
        authenticated: true,
        email: envCredential,
        method: 'environment',
      };
    }

    for (const { id, credential } of listConfiguredProviders(await readKiloConfigs())) {
      if (await isCredentialPresent(credential)) {
        return {
          authenticated: true,
          email: `${id} credentials`,
          method: 'config_file',
        };
      }
    }

    if (this.hasManagedAccountGrant()) {
      return {
        authenticated: true,
        email: 'Kilo Gateway account',
        method: 'managed_account',
      };
    }

    return {
      authenticated: false,
      email: null,
      method: null,
      error: 'Kilo not configured',
    };
  }

  /**
   * Whether kilo.db carries a managed-account grant (`kilo account login`):
   * a row in its `credential` table for the gateway integration. Never reads
   * the credential values, only their existence. Older or moved databases
   * simply report no grant.
   */
  private hasManagedAccountGrant(): boolean {
    const dbPath = getKiloDatabasePath();
    if (!fsSync.existsSync(dbPath)) {
      return false;
    }

    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare("SELECT COUNT(*) AS grants FROM credential WHERE integration_id = 'kilo'")
        .get() as { grants: number } | undefined;
      return (row?.grants ?? 0) > 0;
    } catch {
      // A missing table, a schema change, or a locked database: treat the
      // grant as absent and let the file/env/config checks stand.
      return false;
    } finally {
      db?.close();
    }
  }
}
