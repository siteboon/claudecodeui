import { randomUUID } from 'node:crypto';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { providerModelsService } from '@/modules/providers/index.js';
import { createWorkerWorktree } from '@/modules/worktrees/index.js';

import { collectBotSignals } from './bot-signals.service.js';
import { botsService } from './bots.service.js';

/** The bot dispatcher creates one independently navigable session in a linked project's new worktree. */
export async function createBotWorker(user: number, botId: string, projectId: string, ruleId: string, task: string) {
  const bot = botsService.details(user, botId);
  const project = projectsDb.getProjectById(projectId);
  if (!bot.projectIds.includes(projectId) || !project || project.isArchived) throw new Error('Project unavailable');
  const branch = 'bot/' + ruleId;
  // A linked project can itself be a checkout of a different branch.
  const { heads } = await collectBotSignals('', [projectId], false);
  if (!heads[projectId]) throw new Error('No linked revision');
  const result = await createWorkerWorktree({ projectPath: project.project_path, branch, baseBranch: heads[projectId] });
  const sessionId = randomUUID();
  sessionsDb.createAppSession(sessionId, bot.provider, result.worktreePath, bot.name + ' · ' + task.slice(0, 80));
  if (bot.model) providerModelsService.recordSessionSelection(bot.provider, sessionId, { model: bot.model, effort: bot.effort });
  return { sessionId, branch };
}
