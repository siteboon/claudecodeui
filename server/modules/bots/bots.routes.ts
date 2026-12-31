import express, { type Request } from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

import { botAutomations } from './services/bot-automations.service.js';
import { botsService } from './services/bots.service.js';

function owner(req: Request): number {
  const id = Number((req as Request & { user?: { id?: unknown } }).user?.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new AppError('Authentication required.', { statusCode: 401, code: 'USER_REQUIRED' });
  }
  return id;
}

function field(req: Request, key: string, limit: number, optional = false): string {
  const value: unknown = req.body?.[key];
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > limit || value.includes('\0')) {
    throw new AppError(`Invalid ${key}.`, { statusCode: 400, code: 'INVALID_BOT_FIELD' });
  }
  return value;
}

function selection(req: Request) {
  if (req.body?.model === undefined && req.body?.effort === undefined) return undefined;
  const model = field(req, 'model', 512, true).trim();
  const effort = req.body.effort === undefined ? 'default' : field(req, 'effort', 64).trim();
  if (!model && effort !== 'default') {
    throw new AppError('Choose a model before setting effort.', { statusCode: 400, code: 'INVALID_EFFORT' });
  }
  return { model, effort };
}

function profile(req: Request) {
  const ids: unknown = req.body?.projectIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 100 ||
    !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128))) {
    throw new AppError('Invalid linked projects.', { statusCode: 400, code: 'INVALID_PROJECTS' });
  }
  return {
    name: field(req, 'name', 64).trim(),
    selection: selection(req),
    projectIds: ids === undefined ? undefined : [...new Set<string>(ids)],
    role: field(req, 'role', 8000, true),
    memory: field(req, 'memory', 32000, true),
  };
}

/** Mounted by the server to manage the signed-in user's bots and their Home Chats. */
export const botsRoutes = express.Router();

botsRoutes.get('/', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botsService.list(owner(req))));
}));

botsRoutes.get('/activity', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botAutomations.activity(owner(req))));
}));

botsRoutes.get('/:id/automations', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botAutomations.list(owner(req), String(req.params.id))));
}));

botsRoutes.post('/:id/automations', asyncHandler(async (req, res) => {
  const result = botAutomations.create(owner(req), String(req.params.id), req.body ?? {});
  res.status(201).json(createApiSuccessResponse(result));
}));

botsRoutes.put('/:id/automations/:rule', asyncHandler(async (req, res) => {
  const result = botAutomations.control(owner(req), String(req.params.id), String(req.params.rule), req.body?.action);
  res.json(createApiSuccessResponse(result));
}));

botsRoutes.post('/:id/notices/:notice/dismiss', asyncHandler(async (req, res) => {
  const result = botAutomations.dismiss(owner(req), String(req.params.id), String(req.params.notice), req.body?.resolve === true);
  res.json(createApiSuccessResponse(result));
}));

botsRoutes.post('/:id/notices/:notice/memory', asyncHandler(async (req, res) => {
  const action = field(req, 'action', 8);
  if (action !== 'apply' && action !== 'undo') {
    throw new AppError('Invalid memory action.', { statusCode: 400, code: 'INVALID_ACTION' });
  }
  const result = botAutomations.reviewMemory(owner(req), String(req.params.id), String(req.params.notice), action === 'undo');
  res.json(createApiSuccessResponse(result));
}));

botsRoutes.post('/:id/suggestions/:suggestion', asyncHandler(async (req, res) => {
  const result = botAutomations.decide(owner(req), String(req.params.id), String(req.params.suggestion), field(req, 'action', 10));
  res.json(createApiSuccessResponse(result));
}));

botsRoutes.get('/:id', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botsService.details(owner(req), String(req.params.id))));
}));

botsRoutes.post('/', asyncHandler(async (req, res) => {
  const bot = await botsService.create(owner(req), field(req, 'provider', 32), profile(req));
  res.status(201).json(createApiSuccessResponse(bot));
}));

botsRoutes.put('/:id', asyncHandler(async (req, res) => {
  const bot = await botsService.update(owner(req), String(req.params.id), profile(req), field(req, 'revision', 64));
  res.json(createApiSuccessResponse(bot));
}));

botsRoutes.get('/:id/chats', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botsService.chats(owner(req), String(req.params.id))));
}));

botsRoutes.post('/:id/chats', asyncHandler(async (req, res) => {
  const sessionId = await botsService.startSideChat(
    owner(req), String(req.params.id), field(req, 'provider', 32), field(req, 'title', 128).trim(), selection(req),
  );
  res.status(201).json(createApiSuccessResponse({ sessionId }));
}));

botsRoutes.post('/:id/chat', asyncHandler(async (req, res) => {
  const bot = await botsService.open(owner(req), String(req.params.id), req.body?.fresh === true);
  res.json(createApiSuccessResponse(bot));
}));

botsRoutes.delete('/:id', asyncHandler(async (req, res) => {
  botsService.remove(owner(req), String(req.params.id));
  res.json(createApiSuccessResponse({ removed: true }));
}));
