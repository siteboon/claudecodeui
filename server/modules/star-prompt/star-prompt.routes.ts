import express from 'express';

import { createApiSuccessResponse } from '@/shared/utils.js';

import type { createStarPromptService } from './star-prompt.service.js';

/**
 * Creates the thin star prompt routes. Used by the star prompt module to mount
 * them, and by the route tests with a fake-backed service.
 */
export function createStarPromptRouter(service: ReturnType<typeof createStarPromptService>): express.Router {
  const router = express.Router();

  // A POST, because handing out the prompt uses up one of its asks.
  router.post('/claim', async (_request, response, next) => {
    try {
      response.json(createApiSuccessResponse({ prompt: await service.claimPrompt() }));
    } catch (error) {
      next(error);
    }
  });

  router.post('/star', async (_request, response, next) => {
    try {
      response.json(createApiSuccessResponse(await service.star()));
    } catch (error) {
      next(error);
    }
  });

  router.post('/repository-opened', (_request, response, next) => {
    try {
      service.recordRepositoryOpened();
      response.json(createApiSuccessResponse({ recorded: true }));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
