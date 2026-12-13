import express from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { scanListeningPorts, stopLocalPortProcess } from './port-scanner.service.js';
import { projectConfigService } from './project-config.service.js';

const router = express.Router();

function readProjectPath(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    throw new AppError('projectPath is required.', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
  }
  return raw;
}

router.get('/config', asyncHandler(async (req, res) => {
  const projectPath = readProjectPath(req.query.projectPath);
  const config = projectConfigService.loadConfig(projectPath);
  const runs = projectConfigService.listRuns(projectPath);
  res.json(createApiSuccessResponse({ config, runs }));
}));

router.post('/run-script', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const projectPath = readProjectPath(body.projectPath);
  const scriptName = typeof body.scriptName === 'string' ? body.scriptName.trim() : '';
  if (!scriptName) {
    throw new AppError('scriptName is required.', { code: 'SCRIPT_NAME_REQUIRED', statusCode: 400 });
  }
  const result = await projectConfigService.runScript({
    projectPath,
    scriptName,
    async: body.async === true,
  });
  res.json(createApiSuccessResponse(result));
}));

router.post('/settle', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const projectPath = readProjectPath(body.projectPath);
  const result = await projectConfigService.settleProject(projectPath);
  res.json(createApiSuccessResponse(result));
}));

router.get('/ports', asyncHandler(async (req, res) => {
  const projectPath = typeof req.query.projectPath === 'string' ? req.query.projectPath.trim() : undefined;
  const ports = await scanListeningPorts(projectPath);
  res.json(createApiSuccessResponse({ ports }));
}));

router.post('/ports/:pid/stop', asyncHandler(async (req, res) => {
  const pid = Number.parseInt(String(req.params.pid || ''), 10);
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const projectPath = typeof body.projectPath === 'string' ? body.projectPath.trim() : undefined;
  const result = await stopLocalPortProcess(pid, projectPath);
  if (!result.stopped) {
    throw new AppError(result.reason || 'Could not stop process.', { code: 'PORT_STOP_FAILED', statusCode: 400 });
  }
  res.json(createApiSuccessResponse(result));
}));

export default router;
