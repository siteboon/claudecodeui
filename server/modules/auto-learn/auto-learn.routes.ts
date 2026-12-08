import express from 'express';

import type { AutoLearnProvider } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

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
  router.post('/proposals/:proposalId/approve', respond((req) => proposals.approve(String(req.params.proposalId))));
  router.delete('/proposals/:proposalId', respond((req) => proposals.dismiss(String(req.params.proposalId))));
  return router;
}
