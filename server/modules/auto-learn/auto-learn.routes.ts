import express from 'express';

import type { AutoLearnProvider } from '@/shared/types.js';
import { AppError, readObjectRecord, readStringArray } from '@/shared/utils.js';

import type { createAutoLearnProposalsService } from './auto-learn-proposals.service.js';
import type { createAutoLearnService } from './auto-learn.service.js';

const invalidInput = (message: string): AppError => new AppError(message, {
  code: 'AUTO_LEARN_INVALID_INPUT',
  statusCode: 400,
});

/** Reads a settings change: an optional on/off flag, and an optional learner, the CLI that runs it with one of its models. */
function readUpdate(body: unknown) {
  const input = readObjectRecord(body) ?? {};
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw invalidInput('enabled must be a boolean');
  }
  if (input.learner === undefined) {
    return { enabled: input.enabled as boolean | undefined };
  }

  const learner = readObjectRecord(input.learner);
  if (learner?.provider !== 'claude' && learner?.provider !== 'codex') {
    throw invalidInput('learner.provider must be claude or codex');
  }
  if (typeof learner.model !== 'string' || !learner.model.trim()) {
    throw invalidInput('learner.model must be a model id');
  }
  return {
    enabled: input.enabled as boolean | undefined,
    learner: { provider: learner.provider as AutoLearnProvider, model: learner.model.trim() },
  };
}

/**
 * Reads what the user's card showed for a proposal: the file an approval
 * goes to, and the import lines of a file it creates.
 */
function readReviewedTarget(body: unknown) {
  const input = readObjectRecord(body) ?? {};
  if (typeof input.targetPath !== 'string' || !input.targetPath) {
    throw invalidInput('targetPath must be the file the proposal\'s card names');
  }
  if (input.targetImports === undefined) {
    return { targetPath: input.targetPath };
  }
  // Every entry has to be a string: the reader below drops the ones that are not.
  const targetImports = readStringArray(input.targetImports);
  if (!Array.isArray(input.targetImports) || targetImports?.length !== input.targetImports.length) {
    throw invalidInput('targetImports must be the import lines the proposal\'s card shows');
  }
  return { targetPath: input.targetPath, targetImports };
}

/** Creates thin Auto learn transport handlers around the application services. */
export function createAutoLearnRouter(
  service: ReturnType<typeof createAutoLearnService>,
  proposals: ReturnType<typeof createAutoLearnProposalsService>,
): express.Router {
  const router = express.Router();
  const respond = (operation: (req: express.Request) => unknown | Promise<unknown>) =>
    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      try { res.json(await operation(req)); } catch (error) { next(error); }
    };

  router.get('/', respond(() => service.getStatus()));
  router.put('/', respond((req) => service.update(readUpdate(req.body))));
  router.post('/codex-approval', respond(() => service.approveCodexHook()));

  router.get('/proposals', respond(() => proposals.list()));
  router.get('/proposals/count', respond(() => proposals.count()));
  router.post('/proposals/:proposalId/approve', respond((req) => (
    proposals.approve(String(req.params.proposalId), readReviewedTarget(req.body))
  )));
  router.delete('/proposals/:proposalId', respond((req) => proposals.dismiss(String(req.params.proposalId))));
  return router;
}
