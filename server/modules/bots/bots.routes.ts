import express, { type Request } from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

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

function profile(req: Request) {
  return {
    name: field(req, 'name', 64).trim(),
    role: field(req, 'role', 8000, true),
    memory: field(req, 'memory', 32000, true),
  };
}

/** Mounted by the server to manage the signed-in user's bots and their Home Chats. */
export const botsRoutes = express.Router();

botsRoutes.get('/', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botsService.list(owner(req))));
}));

botsRoutes.get('/:id', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(botsService.details(owner(req), String(req.params.id))));
}));

botsRoutes.post('/', asyncHandler(async (req, res) => {
  const bot = botsService.create(owner(req), field(req, 'provider', 32), profile(req));
  res.status(201).json(createApiSuccessResponse(bot));
}));

botsRoutes.put('/:id', asyncHandler(async (req, res) => {
  const bot = botsService.update(owner(req), String(req.params.id), profile(req), field(req, 'revision', 64));
  res.json(createApiSuccessResponse(bot));
}));

botsRoutes.post('/:id/chat', asyncHandler(async (req, res) => {
  const bot = botsService.open(owner(req), String(req.params.id), req.body?.fresh === true);
  res.json(createApiSuccessResponse(bot));
}));

botsRoutes.delete('/:id', asyncHandler(async (req, res) => {
  botsService.remove(owner(req), String(req.params.id));
  res.json(createApiSuccessResponse({ removed: true }));
}));
