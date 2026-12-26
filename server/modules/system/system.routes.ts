import express from 'express';

import type { createSystemUpdateService } from './system.service.js';
import { hostResourcesService } from './host-resources.service.js';

/** Creates thin system routes that delegate update execution to the service. */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
): express.Router {
  const router = express.Router();

  router.post('/update', async (_request, response, next) => {
    try {
      await systemUpdateService.updateSystem();
    } catch (error) {
      next(error);
    }
  });

  router.get('/host-resources', (request, response, next) => {
    try {
      const includeProcesses = request.query.summary !== 'true';
      response.setHeader('Cache-Control', 'private, no-store');
      response.json({ success: true, data: hostResourcesService.getSnapshot({ includeProcesses }) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/host-resources/kill-pid', (request, response, next) => {
    try {
      const pid = Number(request.body?.pid);
      const result = hostResourcesService.killProcess(pid);
      response.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
