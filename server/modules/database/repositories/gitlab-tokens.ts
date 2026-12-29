/**
 * GitLab tokens repository.
 *
 * Backward-compatible helper layer over generic credentials storage.
 * Tokens are stored in `user_credentials` with `credential_type = 'gitlab_token'`.
 */

import { getConnection } from '@/modules/database/connection.js';
import { credentialsDb } from '@/modules/database/repositories/credentials.js';
import type {
  CredentialPublicRow,
  CreateCredentialResult,
} from '@/shared/types.js';

const GITLAB_TOKEN_TYPE = 'gitlab_token';

type CredentialRow = {
  id: number;
  user_id: number;
  credential_name: string;
  credential_type: string;
  credential_value: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

type GitlabTokenLookup = CredentialRow & {
  gitlab_token: string;
};

export const gitlabTokensDb = {
  /** Creates a GitLab token credential entry. */
  createGitlabToken(
    userId: number,
    tokenName: string,
    gitlabToken: string,
    description: string | null = null
  ): CreateCredentialResult {
    return credentialsDb.createCredential(
      userId,
      tokenName,
      GITLAB_TOKEN_TYPE,
      gitlabToken,
      description
    );
  },

  /** Returns all GitLab tokens (safe shape: no credential value). */
  getGitlabTokens(userId: number): CredentialPublicRow[] {
    return credentialsDb.getCredentials(userId, GITLAB_TOKEN_TYPE);
  },

  /** Returns the most recent active GitLab token value for a user. */
  getActiveGitlabToken(userId: number): string | null {
    return credentialsDb.getActiveCredential(userId, GITLAB_TOKEN_TYPE);
  },

  /**
   * Returns a specific active GitLab token row by id/user, including
   * a `gitlab_token` compatibility field.
   */
  getGitlabTokenById(userId: number, tokenId: number): GitlabTokenLookup | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT *
         FROM user_credentials
         WHERE id = ? AND user_id = ? AND credential_type = ? AND is_active = 1`
      )
      .get(tokenId, userId, GITLAB_TOKEN_TYPE) as CredentialRow | undefined;

    if (!row) return null;

    return {
      ...row,
      gitlab_token: row.credential_value,
    };
  },

  /** Updates active state for a GitLab token. */
  updateGitlabToken(
    userId: number,
    tokenId: number,
    isActive: boolean
  ): boolean {
    return credentialsDb.toggleCredential(userId, tokenId, isActive);
  },

  /** Deletes a GitLab token. */
  deleteGitlabToken(userId: number, tokenId: number): boolean {
    return credentialsDb.deleteCredential(userId, tokenId);
  },

  // Legacy alias used by existing routes
  toggleGitlabToken(userId: number, tokenId: number, isActive: boolean): boolean {
    return gitlabTokensDb.updateGitlabToken(userId, tokenId, isActive);
  },
};
