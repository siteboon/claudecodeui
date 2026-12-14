import express from 'express';

import { requireAuthenticatedUserId } from '@/shared/utils.js';

import type { createSystemUpdateService } from './system.service.js';

/** Creates thin system routes that delegate update execution to the service. */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
): express.Router {
  const router = express.Router();

  router.post('/update', async (request, response, next) => {
    try {
      const result = await systemUpdateService.updateSystem(requireAuthenticatedUserId(request));
      response.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
