import {
  createAcpAccountProbe,
  execCli,
  type AcpAccount,
  type AcpAccountProbeDependencies,
} from '@/modules/providers/acp/acp-account.js';

import { antigravityPreset } from './antigravity-preset.js';

/**
 * agy keeps its OAuth token in the OS keyring when one answers, so sign-in is
 * probed through ACP (see acp-account.ts). agy saves every session as a
 * conversation, even one that never ran a turn, and `session/close` does not
 * remove it, so the probe's session is deleted with `agy conversations clean`.
 */
export type AntigravityAccount = {
  authenticated: boolean;
  /** Plan name from `session/new` `_meta.antigravity.tier.name`, e.g. "Google AI Pro". */
  tier: string | null;
  error: string | null;
};

export const antigravityAccountProbe = createAcpAccountProbe({
  preset: antigravityPreset,
  signInHint: 'Not signed in; run agy and sign in first',
  readIdentity(session) {
    const tier = (session._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined)?.antigravity?.tier?.name;
    return typeof tier === 'string' ? tier : null;
  },
  deleteSession: (binary, sessionId) => execCli(binary, ['conversations', 'clean', '--yes', sessionId]),
});

type ProbeDependencies = Omit<AcpAccountProbeDependencies, 'deleteSession'> & {
  /** Deletes one saved agy conversation by id. */
  deleteConversation?: (conversationId: string) => Promise<void>;
};

/** One view per probe result, so callers sharing a probe (or its cache) get the same object. */
const views = new WeakMap<AcpAccount, AntigravityAccount>();

export async function getAntigravityAccount(
  options: { force?: boolean } = {},
  { deleteConversation, ...dependencies }: ProbeDependencies = {},
): Promise<AntigravityAccount> {
  const account = await antigravityAccountProbe.get(options, { ...dependencies, deleteSession: deleteConversation });
  let view = views.get(account);
  if (!view) {
    view = { authenticated: account.authenticated, tier: account.identity, error: account.error };
    views.set(account, view);
  }
  return view;
}

/** Test hook. */
export function resetAntigravityAccountCache(): void {
  antigravityAccountProbe.reset();
}
