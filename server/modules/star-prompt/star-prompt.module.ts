import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { IS_PLATFORM } from '@/shared/utils.js';

import { createStarPromptRouter } from './star-prompt.routes.js';
import { createStarPromptService } from './star-prompt.service.js';

const execFileAsync = promisify(execFile);

/** app_config key holding what is remembered about the star prompt. */
const STAR_PROMPT_KEY = 'star_prompt';

/** Nobody waits on the prompt, but a gh that never answers must not hold up the next one. */
const GH_TIMEOUT_MS = 10_000;

const starPromptService = createStarPromptService({
  isPlatform: IS_PLATFORM,
  countStartedConversations: (since) => sessionsDb.countAppStartedSessions(since),
  readState: () => appConfigDb.get(STAR_PROMPT_KEY),
  writeState: (value) => appConfigDb.set(STAR_PROMPT_KEY, value),
  runGh: (args) => execFileAsync('gh', args, {
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    timeout: GH_TIMEOUT_MS,
    windowsHide: true,
  }),
  now: () => new Date(),
  logWarn: (message) => console.warn(message),
});

/** Star prompt router assembled for the authenticated server mount. */
export const starPromptRoutes = createStarPromptRouter(starPromptService);
