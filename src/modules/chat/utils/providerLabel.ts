import type { TFunction } from 'i18next';

import type { LLMProvider } from '@/shared/types';

export function getProviderLabel(
  provider: LLMProvider | string,
  t: TFunction<'chat'>,
): string {
  if (provider === 'cursor') return t('messageTypes.cursor');
  if (provider === 'codex') return t('messageTypes.codex');
  if (provider === 'opencode') return t('messageTypes.opencode', { defaultValue: 'OpenCode' });
  if (provider === 'antigravity') return t('messageTypes.antigravity', { defaultValue: 'Antigravity' });
  return t('messageTypes.claude');
}
