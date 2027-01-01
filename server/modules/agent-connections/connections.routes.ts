import express from 'express';
import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { AppError, asyncHandler } from '@/shared/index.js';
import { officialLoginService } from './official-login.service.js';
import type { LLMProvider } from '@/shared/types.js';
import { agentConnectionsService } from './connections.service.js';

const router = express.Router();
router.post('/official-logins', asyncHandler(async (req, res) => {
  const provider = req.body?.provider;
  const name = req.body?.name ?? '';
  if (!['cursor', 'opencode', 'antigravity'].includes(provider) || typeof name !== 'string' || name.length > 80) throw new AppError('官方账号类型或名称无效', { code: 'INVALID_ACCOUNT_LOGIN', statusCode: 400 });
  res.json(await officialLoginService.start(provider as LLMProvider, name.trim()));
}));
router.get('/official-logins/:flowId', asyncHandler(async (req, res) => { res.json(officialLoginService.status(String(req.params.flowId))); }));
router.post('/official-logins/:flowId/code', asyncHandler(async (req, res) => { res.json(officialLoginService.submit(String(req.params.flowId), req.body?.code)); }));
router.delete('/official-logins/:flowId', asyncHandler(async (req, res) => { res.json(officialLoginService.cancel(String(req.params.flowId))); }));

router.get('/', asyncHandler(async (req, res) => {
  res.json(await agentConnectionsService.catalog(req.query.refresh === 'true' ? 'new' : req.query.known === 'true' ? 'known' : 'current'));
}));
router.get('/quotas', asyncHandler(async (req, res) => {
  res.json(await agentConnectionsService.quotasSummary(
    req.query.refresh === 'true',
    (req as typeof req & { user?: { id?: number } }).user?.id,
  ));
}));
router.get('/overage-balances', asyncHandler(async (req, res) => {
  res.json(await agentConnectionsService.overageBalances(req.query.refresh === 'true'));
}));
router.get('/:id/overage', asyncHandler(async (req, res) => {
  res.json(await agentConnectionsService.getOverageBalance(String(req.params.id), req.query.force === 'true'));
}));
router.post('/:id/overage', asyncHandler(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : null;
  if (!body || typeof body.enabled !== 'boolean') {
    throw new AppError('请提供布尔值 enabled（true 开启 / false 关闭）', { code: 'INVALID_OVERAGE_REQUEST', statusCode: 400 });
  }
  const rawLimit = body.hardLimitDollars;
  if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit <= 0 || rawLimit > 2_147_483_647)) {
    throw new AppError('hardLimitDollars 必须是正数', { code: 'INVALID_OVERAGE_REQUEST', statusCode: 400 });
  }
  res.json(await agentConnectionsService.setOverageBalance(String(req.params.id), {
    enabled: body.enabled,
    ...(rawLimit !== undefined ? { hardLimitDollars: rawLimit } : {}),
  }));
}));
router.post('/:id/quota-auto-start', asyncHandler(async (req, res) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') {
    throw new AppError('自动启动开关必须为布尔值', { code: 'INVALID_QUOTA_AUTO_START', statusCode: 400 });
  }
  res.json(await agentConnectionsService.setQuotaAutoStart(String(req.params.id), enabled));
}));
router.post('/:id/select', asyncHandler(async (req, res) => {
  const sessionId = req.body?.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim())) {
    throw new AppError('sessionId 必须是非空字符串', { code: 'INVALID_SESSION_ID', statusCode: 400 });
  }
  res.json(await agentConnectionsService.select(String(req.params.id), sessionId?.trim()));
}));
router.get('/:id/quota', asyncHandler(async (req, res) => { res.json(await agentConnectionsService.quota(String(req.params.id), req.query.force === 'true',
    (req as typeof req & {user?: {id?: number}}).user?.id)); }));
router.post('/claude/accounts', asyncHandler(async (req, res) => { res.json(claudeAccounts.save(req.body || {})); }));
router.delete('/claude/accounts/:id', asyncHandler(async (req, res) => { res.json(claudeAccounts.remove(String(req.params.id))); }));
router.get('/claude/accounts/:id/login', asyncHandler(async (req, res) => { res.json(claudeAccounts.loginStatus(String(req.params.id))); }));
router.post('/claude/accounts/:id/login', asyncHandler(async (req, res) => { res.json(claudeAccounts.startLogin(String(req.params.id))); }));
router.post('/claude/accounts/:id/login/code', asyncHandler(async (req, res) => { res.json(claudeAccounts.submitCode(String(req.params.id), req.body.code)); }));
router.get('/claude/accounts/:id/reset', asyncHandler(async (req, res) => { res.json(await claudeAccounts.resetStatus(String(req.params.id))); }));
router.post('/claude/accounts/:id/reset', asyncHandler(async (req, res) => {
  if (req.body?.confirmed !== true) throw new AppError('请确认使用重置卡后重试', { code: 'INVALID_RESET_REQUEST', statusCode: 400 });
  res.json(await claudeAccounts.useReset(String(req.params.id), req.body?.grantId, req.body?.requestId));
}));
router.delete('/claude/accounts/:id/login',asyncHandler(async (req, res) => { res.json(claudeAccounts.cancelLogin(String(req.params.id))); }));
/** JWT-protected account selector used by the single chat composer and manager. */
export const agentConnectionsRoutes = router;
