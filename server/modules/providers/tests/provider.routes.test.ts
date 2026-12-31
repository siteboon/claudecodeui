import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeProviderModels } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CodexProviderModels } from '@/modules/providers/list/codex/codex-models.provider.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';
import { retryPendingTranscriptErasures } from '@/modules/providers/services/transcript-erasure.service.js';
import type { createApiSuccessResponse } from '@/shared/index.js';
import type { IProvider, IProviderModels } from '@/shared/interfaces.js';
import type { BackgroundTaskSummary, WorkflowAgentActivity } from '@/shared/types.js';
import { AppError, IS_PLATFORM } from '@/shared/utils.js';

// These tests read the built-in Claude and Codex catalogs. The real CLIs are
// not asked which models they offer: that would start them on every run.
(providerRegistry.resolveProvider('claude') as { models: IProviderModels }).models = new ClaudeProviderModels({
  readBedrockTarget: async () => null,
  listCliModels: async () => [],
});
(providerRegistry.resolveProvider('codex') as { models: IProviderModels }).models = new CodexProviderModels({
  readBedrockTarget: async () => null,
  readCliCatalog: async () => ({ models: [] }),
});

async function withProviderServer(
  run: (baseUrl: string, workspacePath: string) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, path.join(tempDirectory, 'workspace'));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session creation route names a CloudCLI session from the initial message', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'abcd  efg\nhij klm nop',
      }),
    });
    const payload = await response.json() as {
      data: { sessionId: string; sessionName: string };
    };

    assert.equal(response.status, 201);
    assert.equal(payload.data.sessionName, 'abcd efg hij klm');
    assert.equal(
      sessionsDb.getSessionById(payload.data.sessionId)?.custom_name,
      'abcd efg hij klm',
    );
  });
});

test('session creation records the composer selection on the new row', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const response = await fetch(`${baseUrl}/api/providers/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'codex',
        projectPath: workspacePath,
        initialMessage: 'hello',
        model: 'gpt-5.4',
        effort: 'high',
        // Codex has no plan mode, so this one is not recorded.
        permissionMode: 'plan',
      }),
    });
    const payload = await response.json() as { data: { sessionId: string } };
    const row = sessionsDb.getSessionById(payload.data.sessionId);

    assert.equal(response.status, 201);
    assert.equal(row?.model, 'gpt-5.4');
    assert.equal(row?.effort, 'high');
    assert.equal(row?.permission_mode, null);
  });
});

test('conversation search streams title matches before transcript results', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession(
      'title-only-session',
      'codex',
      workspacePath,
      'Release planning notes',
    );
    const transcriptPath = path.join(path.dirname(workspacePath), 'codex-search.jsonl');
    await writeFile(transcriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T09:00:00.000Z',
      payload: {
        type: 'user_message',
        kind: 'plain',
        message: 'Release planning also appears in this conversation.',
      },
    })}\n`);
    sessionsDb.createSession(
      'transcript-session',
      'codex',
      workspacePath,
      'Unrelated session',
      undefined,
      undefined,
      transcriptPath,
    );

    const response = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=release%20planning&limit=50`,
    );
    const eventStream = await response.text();
    const titleEventIndex = eventStream.indexOf('event: title-results');
    const conversationEventIndex = eventStream.indexOf('event: result');
    const doneEventIndex = eventStream.indexOf('event: done');

    assert.equal(response.status, 200);
    assert.ok(titleEventIndex >= 0);
    assert.ok(conversationEventIndex > titleEventIndex);
    assert.ok(doneEventIndex > titleEventIndex);

    const titleDataLine = eventStream
      .slice(titleEventIndex, conversationEventIndex)
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(titleDataLine);

    const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
      titleResults: Array<{
        sessionId: string;
        sessionTitle: string;
        provider: string;
      }>;
    };
    assert.equal(titlePayload.titleResults.length, 1);
    assert.equal(titlePayload.titleResults[0]?.sessionId, 'title-only-session');
    assert.equal(titlePayload.titleResults[0]?.sessionTitle, 'Release planning notes');
    assert.equal(titlePayload.titleResults[0]?.provider, 'codex');
  });
});

test('reasoning effort is persisted and returned with the active session model', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('effort-session', 'codex', workspacePath);

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-effort`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ effort: 'ultra' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { effort: string; sessionId: string };
    };

    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.effort, 'ultra');
    assert.equal(sessionsDb.getSessionById('effort-session')?.effort, 'ultra');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-model`,
    );
    const readPayload = await readResponse.json() as {
      data: { effort: string | null; sessionId: string };
    };

    assert.equal(readResponse.status, 200);
    assert.equal(readPayload.data.sessionId, 'effort-session');
    assert.equal(readPayload.data.effort, 'ultra');
  });
});

test('permission mode is persisted per session and seeds the project selection', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('mode-session', 'codex', workspacePath);
    const postMode = (permissionMode: string) => fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-permission-mode`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permissionMode }),
      },
    );

    // Codex has no plan mode.
    assert.equal((await postMode('plan')).status, 400);
    assert.equal((await postMode('acceptEdits')).status, 200);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');
    // A Claude URL cannot store Claude's plan mode on this Codex session.
    const crossProvider = await fetch(
      `${baseUrl}/api/providers/claude/sessions/mode-session/active-permission-mode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissionMode: 'plan' }) },
    );
    assert.equal(crossProvider.status, 400);
    assert.equal(sessionsDb.getSessionById('mode-session')?.permission_mode, 'acceptEdits');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/mode-session/active-model`,
    );
    const readPayload = await readResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(readPayload.data.permissionMode, 'acceptEdits');

    const projectResponse = await fetch(
      `${baseUrl}/api/providers/codex/project-selection?workspacePath=${encodeURIComponent(workspacePath)}`,
    );
    const projectPayload = await projectResponse.json() as { data: { permissionMode: string | null } };
    assert.equal(projectResponse.status, 200);
    assert.equal(projectPayload.data.permissionMode, 'acceptEdits');

    assert.equal((await fetch(`${baseUrl}/api/providers/codex/project-selection`)).status, 400);
  });
});

test('model routes expose immutable defaults and full custom model CRUD', async () => {
  await withProviderServer(async (baseUrl) => {
    const initialResponse = await fetch(`${baseUrl}/api/providers/codex/models`);
    const initialPayload = await initialResponse.json() as {
      data: {
        cache?: unknown;
        models: {
          OPTIONS: Array<{ recordId?: number; value: string; isCustom: boolean }>;
        };
      };
    };
    assert.equal(initialResponse.status, 200);
    assert.equal('cache' in initialPayload.data, false);
    const predefined = initialPayload.data.models.OPTIONS[0];
    assert.equal(predefined.isCustom, false);
    assert.equal(predefined.recordId, undefined);

    const createResponse = await fetch(`${baseUrl}/api/providers/codex/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Gateway GPT', id: 'gateway/gpt' }),
    });
    const createPayload = await createResponse.json() as {
      data: { model: { recordId: number; value: string; label: string; isCustom: boolean } };
    };
    assert.equal(createResponse.status, 201);
    assert.equal(createPayload.data.model.isCustom, true);
    const customRecordId = createPayload.data.model.recordId;

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway GPT Updated', id: 'gateway/gpt-v2' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { model: { value: string; label: string } };
    };
    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.model.value, 'gateway/gpt-v2');
    assert.equal(updatePayload.data.model.label, 'Gateway GPT Updated');

    const immutableResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/999999`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Changed', id: 'changed' }),
      },
    );
    const immutablePayload = await immutableResponse.json() as { error: { code: string } };
    assert.equal(immutableResponse.status, 404);
    assert.equal(immutablePayload.error.code, 'MODEL_NOT_FOUND');

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      { method: 'DELETE' },
    );
    const deletePayload = await deleteResponse.json() as {
      data: { models: { OPTIONS: Array<{ recordId: number }> } };
    };
    assert.equal(deleteResponse.status, 200);
    assert.equal(
      deletePayload.data.models.OPTIONS.some((option) => option.recordId === customRecordId),
      false,
    );
  });
});

test('the refresh route returns the catalog of a provider with nothing to list again', async () => {
  await withProviderServer(async (baseUrl) => {
    type CatalogPayload = { success: boolean; data: { provider: string; models: { OPTIONS: unknown[]; DEFAULT: string } } };
    const read = await (await fetch(`${baseUrl}/api/providers/cursor/models`)).json() as CatalogPayload;

    const response = await fetch(`${baseUrl}/api/providers/cursor/models/refresh`, { method: 'POST' });
    const refreshed = await response.json() as CatalogPayload;

    assert.equal(response.status, 200);
    assert.equal(refreshed.success, true);
    assert.equal(refreshed.data.provider, 'cursor');
    assert.deepEqual(refreshed.data.models, read.data.models);
    assert.equal('BEDROCK' in refreshed.data.models, false);
  });
});

test('the custom-only route restricts a provider catalog to its custom models', async () => {
  await withProviderServer(async (baseUrl) => {
    type Catalog = {
      OPTIONS: Array<{ value: string; isCustom: boolean }>;
      DEFAULT: string;
      CUSTOM_MODELS_ONLY?: boolean;
    };
    const readCatalog = async (provider: string): Promise<Catalog> => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`);
      return (await response.json() as { data: { models: Catalog } }).data.models;
    };
    const putCustomOnly = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models/custom-only`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: { provider: string; models: Catalog };
          error?: { code: string };
        },
      };
    };

    const builtIn = await readCatalog('codex');
    assert.equal(builtIn.CUSTOM_MODELS_ONLY, false);
    assert.ok(builtIn.OPTIONS.length > 0);

    for (const [model, id] of [['Gateway One', 'gateway/one'], ['Gateway Two', 'gateway/two']]) {
      const created = await fetch(`${baseUrl}/api/providers/codex/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, id }),
      });
      assert.equal(created.status, 201);
    }

    const enabled = await putCustomOnly('codex', { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.payload.data?.provider, 'codex');
    assert.deepEqual(
      enabled.payload.data?.models.OPTIONS.map((option) => option.value),
      ['gateway/one', 'gateway/two'],
    );
    assert.equal(enabled.payload.data?.models.DEFAULT, 'gateway/one');
    assert.equal(enabled.payload.data?.models.CUSTOM_MODELS_ONLY, true);
    // Persisted, and scoped to the one provider.
    assert.deepEqual(await readCatalog('codex'), enabled.payload.data?.models);
    assert.equal((await readCatalog('cursor')).CUSTOM_MODELS_ONLY, false);

    for (const invalid of [{}, { enabled: 'true' }, { enabled: 1 }, []]) {
      const rejected = await putCustomOnly('codex', invalid);
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, 'INVALID_CUSTOM_MODELS_ONLY');
    }
    assert.equal((await readCatalog('codex')).CUSTOM_MODELS_ONLY, true);

    const disabled = await putCustomOnly('codex', { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.payload.data?.models.DEFAULT, builtIn.DEFAULT);
    assert.equal(
      disabled.payload.data?.models.OPTIONS.length,
      builtIn.OPTIONS.length + 2,
    );
  });
});

test('custom model routes accept, validate, and return reasoning-effort levels', async () => {
  await withProviderServer(async (baseUrl) => {
    const postModel = async (provider: string, body: unknown) => {
      const response = await fetch(`${baseUrl}/api/providers/${provider}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        payload: await response.json() as {
          data?: {
            model: { recordId: number; effort?: unknown };
            models: { OPTIONS: Array<{ value: string; effort?: unknown }> };
          };
          error?: { code: string; message?: string };
        },
      };
    };

    const created = await postModel('claude', {
      model: 'My Custom Model',
      id: 'my-custom-model',
      effort: { values: [' low ', 'high'], default: 'high' },
    });
    const expectedEffort = { default: 'high', values: [{ value: 'low' }, { value: 'high' }] };
    assert.equal(created.status, 201);
    assert.deepEqual(created.payload.data?.model.effort, expectedEffort);

    const catalogResponse = await fetch(`${baseUrl}/api/providers/claude/models`);
    const catalogPayload = await catalogResponse.json() as {
      data: { models: { OPTIONS: Array<{ value: string; effort?: unknown }>; EFFORT_LEVELS?: string[] } };
    };
    assert.deepEqual(
      catalogPayload.data.models.OPTIONS.find((option) => option.value === 'my-custom-model')?.effort,
      expectedEffort,
    );
    // The model library's toggles come from here, not from the built-in models.
    assert.deepEqual(
      catalogPayload.data.models.EFFORT_LEVELS,
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    );

    // OpenCode's allowed levels do not depend on which upstream providers the
    // machine running the tests has connected.
    const openCodeModel = await postModel('opencode', {
      model: 'Router model',
      id: 'openrouter/router-model',
      effort: { values: ['none', 'high'] },
    });
    assert.equal(openCodeModel.status, 201, JSON.stringify(openCodeModel.payload));
    assert.deepEqual(openCodeModel.payload.data?.model.effort, { values: [{ value: 'none' }, { value: 'high' }] });

    // A PATCH from a client that predates effort metadata keeps the levels.
    const renameResponse = await fetch(
      `${baseUrl}/api/providers/claude/models/${created.payload.data?.model.recordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Renamed', id: 'my-custom-model' }),
      },
    );
    const renamePayload = await renameResponse.json() as { data: { model: { effort?: unknown } } };
    assert.equal(renameResponse.status, 200);
    assert.deepEqual(renamePayload.data.model.effort, expectedEffort);

    const invalidPayloads: Array<{ provider: string; effort: unknown; code: string }> = [
      { provider: 'claude', effort: { values: ['low', 'low'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low', ''] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['low'], default: 'high' }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: { values: ['turbo'] }, code: 'INVALID_MODEL_EFFORT' },
      { provider: 'claude', effort: 'high', code: 'INVALID_MODEL_EFFORT' },
      { provider: 'cursor', effort: { values: ['low'] }, code: 'MODEL_EFFORT_NOT_SUPPORTED' },
    ];
    for (const [index, invalid] of invalidPayloads.entries()) {
      const rejected = await postModel(invalid.provider, {
        model: `Invalid ${index}`,
        id: `invalid-${index}`,
        effort: invalid.effort,
      });
      assert.equal(rejected.status, 400, JSON.stringify(invalid));
      assert.equal(rejected.payload.error?.code, invalid.code, JSON.stringify(invalid));
    }

    // An oversized list is refused by its length, before any entry is walked:
    // the JSON parser accepts bodies of up to 50 MB.
    const oversized = await postModel('claude', {
      model: 'Oversized',
      id: 'oversized',
      effort: { values: Array.from({ length: 33 }, (_, index) => `level-${index}`) },
    });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.payload.error?.code, 'INVALID_MODEL_EFFORT');
    assert.match(oversized.payload.error?.message ?? '', /at most 32 effort levels/);
  });
});

test('the running-sessions route reports a session held open for background work', async () => {
  // The client polls this route to keep every tab's activity map in step, so
  // a session whose turn ended but whose agent is still running has to be in
  // the payload — flagged as background work, with the tasks to show and stop.
  const tasks: BackgroundTaskSummary[] = [{
    taskId: 'a73dc7a6442f7c415',
    toolUseId: 'toolu_013sUz4iWcNjN6BskVkHUCAr',
    taskType: 'local_agent',
    description: 'Investigate the flaky test',
    startedAt: 1_700_000_000_000,
  }];
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => [{
    id: 'claude',
    runtime: { listBackgroundWork: () => [{ sessionId: 'held-session', tasks }] },
  } as unknown as IProvider];

  try {
    await withProviderServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/providers/sessions/running`);
      const payload = await response.json() as { data: { sessions: unknown[] } };

      assert.equal(response.status, 200);
      assert.deepEqual(payload.data.sessions, [{
        sessionId: 'held-session',
        provider: 'claude',
        startedAt: 1_700_000_000_000,
        lastSeq: 0,
        background: true,
        canInterrupt: false,
        tasks,
      }]);
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
  }
});

test('the CLI update route refuses while that provider is busy in a session', {
  skip: IS_PLATFORM ? 'platform mode refuses every CLI update before the busy check' : false,
}, async () => {
  // A session held open for background work counts as busy, like a running
  // chat: replacing the CLI under it could break the work it is still doing.
  const realListProviders = providerRegistry.listProviders;
  providerRegistry.listProviders = () => ['claude', 'codex'].map((id) => ({
    id,
    runtime: { listBackgroundWork: () => [{ sessionId: `held-${id}-session`, tasks: [] }] },
  } as unknown as IProvider));

  // The route runs the real service, so the CLI it would update is a stub that
  // only logs its calls: if the busy guard ever broke, this test must not run
  // `claude update` on the developer's own install. PATH holds only the stub's
  // folder, so a broken guard finds neither a `codex` to update nor `npm`.
  const cliDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-cli-'));
  const callLog = path.join(cliDirectory, 'calls.log');
  const stubPath = path.join(cliDirectory, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  await writeFile(callLog, '');
  await writeFile(
    stubPath,
    process.platform === 'win32'
      ? `@echo off\r\necho %* >> "${callLog}"\r\necho 2.1.200 (Claude Code)\r\n`
      : `#!/bin/sh\necho "$*" >> "${callLog}"\necho "2.1.200 (Claude Code)"\n`,
  );
  await chmod(stubPath, 0o755);
  const previousCliPath = process.env.CLAUDE_CLI_PATH;
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const previousPath = process.env[pathKey];
  process.env.CLAUDE_CLI_PATH = stubPath;
  process.env[pathKey] = cliDirectory;

  try {
    await withProviderServer(async (baseUrl) => {
      const busy = await fetch(`${baseUrl}/api/providers/claude/cli/update`, { method: 'POST' });
      const busyPayload = await busy.json() as { error: { code: string } };
      assert.equal(busy.status, 409);
      assert.equal(busyPayload.error.code, 'PROVIDER_CLI_BUSY');
      assert.equal(await readFile(callLog, 'utf8'), '', 'a refused update never runs the CLI');

      // Codex updates separately from CloudCLI too, so the same guard applies.
      const codex = await fetch(`${baseUrl}/api/providers/codex/cli/update`, { method: 'POST' });
      const codexPayload = await codex.json() as { error: { code: string } };
      assert.equal(codex.status, 409);
      assert.equal(codexPayload.error.code, 'PROVIDER_CLI_BUSY');
    });
  } finally {
    providerRegistry.listProviders = realListProviders;
    if (previousPath === undefined) {
      delete process.env[pathKey];
    } else {
      process.env[pathKey] = previousPath;
    }
    if (previousCliPath === undefined) {
      delete process.env.CLAUDE_CLI_PATH;
    } else {
      process.env.CLAUDE_CLI_PATH = previousCliPath;
    }
    await rm(cliDirectory, { recursive: true, force: true });
  }
});

const WORKFLOW_SESSION_ID = 'claude-workflow-routes-session';
const WORKFLOW_RUN_ID = 'wf_16fbf852-274';
const FINISHED_AGENT_ID = 'aa1e064cf8bd159d6';
const UNREPORTED_AGENT_ID = 'ab89f2cde612a51b1';

/**
 * Writes a workflow run's directory the way a real run leaves it under the
 * session's transcript directory: one `agent-<id>.jsonl` per agent, in the
 * row shape an Agent subagent's transcript has, and the journal beside them.
 */
async function writeWorkflowRun(projectDirectory: string): Promise<string> {
  const sessionPath = path.join(projectDirectory, `${WORKFLOW_SESSION_ID}.jsonl`);
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(sessionPath, `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: WORKFLOW_SESSION_ID, timestamp: '2026-08-21T10:32:10.000Z', message: { role: 'user', content: 'audit the frontend' } })}\n`, 'utf8');

  const runDir = path.join(projectDirectory, WORKFLOW_SESSION_ID, 'subagents', 'workflows', WORKFLOW_RUN_ID);
  await mkdir(runDir, { recursive: true });

  const agentRows = (agentId: string) => [
    { parentUuid: null, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u1`, timestamp: '2026-08-21T10:32:20.000Z', message: { role: 'user', content: 'You are the analysis step of a code-quality audit.' } },
    { parentUuid: `${agentId}-u1`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a1`, timestamp: '2026-08-21T10:32:25.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'tool_use', id: `toolu_${agentId}_1`, name: 'Grep', input: { pattern: 'useSidebar' } }] } },
    { parentUuid: `${agentId}-a1`, isSidechain: true, agentId, type: 'user', uuid: `${agentId}-u2`, timestamp: '2026-08-21T10:32:26.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}_1`, content: 'src/modules/sidebar/useSidebar.ts' }] } },
    { parentUuid: `${agentId}-u2`, isSidechain: true, agentId, type: 'assistant', uuid: `${agentId}-a2`, timestamp: '2026-08-21T10:32:40.000Z', message: { role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'One hook owns the sidebar.' }] } },
  ];
  for (const agentId of [FINISHED_AGENT_ID, UNREPORTED_AGENT_ID]) {
    await writeFile(path.join(runDir, `agent-${agentId}.jsonl`), `${agentRows(agentId).map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    await writeFile(path.join(runDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', spawnDepth: 1 }), 'utf8');
  }
  const journal = [
    { type: 'started', key: 'v2:one', agentId: FINISHED_AGENT_ID, label: 'audit:sidebar', phase: 'Audit' },
    { type: 'started', key: 'v2:two', agentId: UNREPORTED_AGENT_ID, label: 'synthesize', phase: 'Synthesize' },
    { type: 'result', key: 'v2:one', agentId: FINISHED_AGENT_ID, result: { area: 'sidebar' } },
  ];
  await writeFile(path.join(runDir, 'journal.jsonl'), `${journal.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  return sessionPath;
}

test('the workflow agent route reads an agent\'s timeline and status from its run directory', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const sessionPath = await writeWorkflowRun(workspacePath);
    const now = new Date().toISOString();
    sessionsDb.createSession(WORKFLOW_SESSION_ID, 'claude', workspacePath, 'Workflow session', now, now, sessionPath);

    const agentUrl = (runId: string, agentId: string) =>
      `${baseUrl}/api/providers/sessions/${WORKFLOW_SESSION_ID}/workflows/${runId}/agents/${agentId}`;

    // The SDK streams none of an agent's rows to the parent, so its transcript
    // is the only record of what it did — read on demand, capped like an
    // Agent card's, and settled by the journal beside it.
    const finishedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, FINISHED_AGENT_ID));
    const finished = (await finishedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(finishedResponse.status, 200);
    assert.deepEqual(finished.agent, { id: FINISHED_AGENT_ID, label: 'audit:sidebar', model: 'claude-opus-4-1', status: 'completed' });
    assert.equal(finished.activityCount, 2);
    assert.deepEqual(finished.activity.map((entry) => entry.kind), ['tool', 'text']);
    assert.equal(finished.activity[0]?.toolName, 'Grep');
    assert.deepEqual(finished.activity[0]?.toolInput, { pattern: 'useSidebar' });
    assert.deepEqual(finished.activity[0]?.toolResult, { content: 'src/modules/sidebar/useSidebar.ts', isError: false });
    assert.equal(finished.activity[1]?.content, 'One hook owns the sidebar.');

    // A `started` with no `result` or `failed`, and no live run of the session
    // to still be working in: nothing can report for it any more.
    const unreportedResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, UNREPORTED_AGENT_ID));
    const unreported = (await unreportedResponse.json() as { data: WorkflowAgentActivity }).data;
    assert.equal(unreportedResponse.status, 200);
    assert.equal(unreported.agent.status, 'stopped');
    assert.equal(unreported.agent.label, 'synthesize');

    // Both ids name a file under the session directory, so neither may carry
    // anything but the harness's own shapes — not even a well-formed
    // directory that happens to exist.
    for (const [runId, agentId, code] of [
      [`${WORKFLOW_RUN_ID}%2F..`, FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      ['subagents', FINISHED_AGENT_ID, 'INVALID_WORKFLOW_RUN_ID'],
      [WORKFLOW_RUN_ID, '..%2Fjournal', 'INVALID_WORKFLOW_AGENT_ID'],
      [WORKFLOW_RUN_ID, 'aa1e064cf8bd159d', 'INVALID_WORKFLOW_AGENT_ID'],
    ] as const) {
      const response = await fetch(agentUrl(runId, agentId));
      const payload = await response.json() as { error: { code: string } };
      assert.equal(response.status, 400, `${runId}/${agentId}`);
      assert.equal(payload.error.code, code);
    }

    const missingResponse = await fetch(agentUrl(WORKFLOW_RUN_ID, 'a0000000000000000'));
    const missing = await missingResponse.json() as { error: { code: string } };
    assert.equal(missingResponse.status, 404);
    assert.equal(missing.error.code, 'WORKFLOW_AGENT_NOT_FOUND');
  });
});

type SessionRemovalPreviewResponse = ReturnType<typeof createApiSuccessResponse<
  Awaited<ReturnType<typeof sessionsService.getSessionRemovalPreview>>
>>;
type SessionRemovalResponse = ReturnType<typeof createApiSuccessResponse<
  Awaited<ReturnType<typeof sessionsService.deleteOrArchiveSessionById>>
>>;
type SessionRemovalErrorResponse = { error: { code: string } };

test('session removal previews and archives an entire fork branch beyond the loaded sidebar', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root');
    for (const [id, parent] of [['child', 'root'], ['grandchild', 'child'], ['sibling', 'root']]) {
      sessionsDb.createForkedSession({
        sessionId: id, forkedFromSessionId: parent, provider: 'claude', projectPath: workspacePath,
        providerSessionId: `${id}-native`, jsonlPath: path.join(workspacePath, `${id}.jsonl`),
        customName: id, model: null, effort: null,
      });
    }
    sessionsDb.createSession('other', 'claude', workspacePath, 'Other');
    sessionsDb.updateSessionIsArchived('child', true);

    const previewResponse = await fetch(`${endpoint}/removal`);
    assert.equal(previewResponse.status, 200);
    const { data: preview } = await previewResponse.json() as SessionRemovalPreviewResponse;
    assert.equal(preview.sessionCount, 3);
    assert.equal(preview.archivedDescendantCount, 0);
    assert.equal((await fetch(`${endpoint}?includeDescendants=true`, { method: 'DELETE' })).status, 400);

    const singleResponse = await fetch(endpoint, { method: 'DELETE' });
    assert.equal(singleResponse.status, 200);
    const { data: single } = await singleResponse.json() as SessionRemovalResponse;
    assert.deepEqual(single.sessionIds, ['root']);
    assert.equal(sessionsDb.getSessionById('grandchild')?.isArchived, 0);
    sessionsDb.updateSessionIsArchived('root', false);

    sessionsDb.updateSessionIsArchived('child', false);
    const stale = await fetch(`${endpoint}?includeDescendants=true&expectedScope=${preview.scope}`, { method: 'DELETE' });
    assert.equal(stale.status, 409);
    const { error: staleError } = await stale.json() as SessionRemovalErrorResponse;
    assert.equal(staleError.code, 'SESSION_REMOVAL_SCOPE_CHANGED');
    assert.equal(sessionsDb.getSessionById('root')?.isArchived, 0);
    assert.equal(sessionsDb.getSessionById('sibling')?.isArchived, 0);

    const currentResponse = await fetch(`${endpoint}/removal`);
    assert.equal(currentResponse.status, 200);
    const { data: current } = await currentResponse.json() as SessionRemovalPreviewResponse;
    const archive = await fetch(`${endpoint}?includeDescendants=true&expectedScope=${current.scope}`, { method: 'DELETE' });
    assert.equal(archive.status, 200);
    const { data: archived } = await archive.json() as SessionRemovalResponse;
    assert.deepEqual(new Set(archived.sessionIds), new Set(['root', 'child', 'grandchild', 'sibling']));
    assert.equal(sessionsDb.getSessionById('other')?.isArchived, 0);
    assert.deepEqual(
      new Set(sessionsDb.getArchivedSessions().map((session) => session.session_id)),
      new Set(['root', 'child', 'grandchild', 'sibling']),
    );
  });
});

test('deleting Codex history blocks retained references and permits deleting the confirmed branch', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    await mkdir(workspacePath);
    const rootFile = path.join(workspacePath, 'root.jsonl');
    const childFile = path.join(workspacePath, 'child.jsonl');
    const independentFile = path.join(workspacePath, 'independent.jsonl');
    const metadata = (payload: unknown) => JSON.stringify({ type: 'session_meta', payload }) + '\n';
    const rootContents = metadata({ id: 'root' });
    await writeFile(rootFile, rootContents);
    await writeFile(childFile, metadata({
      id: 'child-native',
      history_base: { thread_id: 'root', end_byte_offset: Buffer.byteLength(rootContents) },
    }));
    await writeFile(independentFile, metadata({ id: 'external-native', forked_from_id: 'root' }));
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, rootFile);
    sessionsDb.createForkedSession({
      sessionId: 'child', forkedFromSessionId: 'root', provider: 'codex', projectPath: workspacePath,
      providerSessionId: 'child-native', jsonlPath: childFile, customName: 'Referenced child', model: null, effort: null,
    });
    sessionsDb.createSession('external', 'codex', workspacePath, 'Other session', undefined, undefined, independentFile);
    sessionsDb.updateSessionIsArchived('child', true);

    const previewResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(previewResponse.status, 200);
    const { data: preview } = await previewResponse.json() as SessionRemovalPreviewResponse;
    assert.equal(preview.sessionCount, 2);
    assert.equal(preview.archivedDescendantCount, 1);
    assert.deepEqual(preview.singleBlockers, [{ sessionId: 'child', title: 'Referenced child' }]);
    assert.deepEqual(preview.branchBlockers, []);
    const single = await fetch(`${endpoint}?force=true`, { method: 'DELETE' });
    assert.equal(single.status, 409);
    const { error: singleError } = await single.json() as SessionRemovalErrorResponse;
    assert.equal(singleError.code, 'SESSION_HISTORY_IN_USE');
    assert.equal(await readFile(rootFile, 'utf8'), rootContents);

    // A native reference can exist outside the recorded app tree and can
    // appear after the preview but before confirmation.
    await writeFile(independentFile, metadata({
      id: 'external-native',
      history_base: { thread_id: 'child-native', end_byte_offset: Buffer.byteLength(await readFile(childFile)) },
    }));
    const branchUrl = `${endpoint}?force=true&includeDescendants=true&expectedScope=${preview.scope}`;
    const blocked = await fetch(branchUrl, { method: 'DELETE' });
    assert.equal(blocked.status, 409);
    const { error: blockedError } = await blocked.json() as SessionRemovalErrorResponse;
    assert.equal(blockedError.code, 'SESSION_HISTORY_IN_USE');
    assert.ok(sessionsDb.getSessionById('child'));
    const refreshedResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(refreshedResponse.status, 200);
    const { data: refreshed } = await refreshedResponse.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(refreshed.branchBlockers, [{ sessionId: 'external', title: 'Other session' }]);

    await writeFile(independentFile, metadata({ id: 'external-native', forked_from_id: 'child-native' }));
    const deleted = await fetch(branchUrl, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    const { data } = await deleted.json() as SessionRemovalResponse;
    assert.deepEqual(new Set(data.sessionIds), new Set(['root', 'child']));
    assert.deepEqual(data.activeSessionIds, ['root']);
    assert.equal(data.deletedFromDisk, true);
    assert.equal(sessionsDb.getSessionById('root'), null);
    assert.equal(sessionsDb.getSessionById('child'), null);
    assert.ok(sessionsDb.getSessionById('external'));
    await assert.rejects(readFile(rootFile), { code: 'ENOENT' });
    await assert.rejects(readFile(childFile), { code: 'ENOENT' });
    assert.ok(await readFile(independentFile));
  });
});

test('a branch with an invalid transcript is rejected before removing sessions or files', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    await mkdir(workspacePath);
    const rootFile = path.join(workspacePath, 'root.jsonl');
    const badFile = path.join(workspacePath, 'directory.jsonl');
    await writeFile(rootFile, 'root transcript');
    await mkdir(badFile);
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root', undefined, undefined, rootFile);
    sessionsDb.createForkedSession({
      sessionId: 'child', forkedFromSessionId: 'root', provider: 'claude', projectPath: workspacePath,
      providerSessionId: 'child-native', jsonlPath: badFile, customName: 'Child', model: null, effort: null,
    });

    const previewResponse = await fetch(`${endpoint}/removal?force=true`);
    assert.equal(previewResponse.status, 200);
    const { data } = await previewResponse.json() as SessionRemovalPreviewResponse;
    const response = await fetch(`${endpoint}?force=true&includeDescendants=true&expectedScope=${data.scope}`, { method: 'DELETE' });
    assert.equal(response.status, 500);
    assert.equal(await readFile(rootFile, 'utf8'), 'root transcript');
    assert.ok(sessionsDb.getSessionById('root'));
    assert.ok(sessionsDb.getSessionById('child'));
  });
});

test('a failed DB deletion leaves the original transcript and rolls back its erasure request', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const file = path.join(workspacePath, 'session.jsonl');
    await writeFile(file, 'original transcript');
    sessionsDb.createSession('session', 'claude', workspacePath, 'Session', undefined, undefined, file);
    getConnection().exec(`
      CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions
      BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END;
    `);

    const response = await fetch(`${baseUrl}/api/providers/sessions/session?force=true`, { method: 'DELETE' });
    assert.equal(response.status, 500);
    assert.ok(sessionsDb.getSessionById('session'));
    assert.deepEqual(sessionsDb.getPendingTranscriptErasures(), []);
    assert.equal(await readFile(file, 'utf8'), 'original transcript');
  });
});

test('an erasure survives a restart, suppresses reimport, and waits for native history references', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const nativeSessions = path.join(workspacePath, 'sessions');
    await mkdir(nativeSessions, { recursive: true });
    const file = path.join(nativeSessions, 'rollout-source.jsonl');
    const contents = JSON.stringify({ type: 'session_meta', payload: { id: 'source', cwd: workspacePath } }) + '\n';
    await writeFile(file, contents);
    sessionsDb.createSession('source', 'codex', workspacePath, 'Source', undefined, undefined, file);
    const unlink = fs.unlinkSync;
    const failure = t.mock.method(fs, 'unlinkSync', (target: Parameters<typeof unlink>[0]) => {
      if (path.basename(String(target)) !== path.basename(file)) return unlink(target);
      assert.equal(sessionsDb.getSessionById('source'), null);
      assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, file);
      throw Object.assign(new Error('temporary erasure failure'), { code: 'EACCES' });
    });
    try {
      const response = await fetch(`${baseUrl}/api/providers/sessions/source?force=true`, { method: 'DELETE' });
      assert.equal(response.status, 500);
      assert.equal((await response.json() as SessionRemovalErrorResponse).error.code, 'SESSION_REMOVAL_CLEANUP_FAILED');
      assert.equal(failure.mock.callCount(), 1);
      assert.equal(await readFile(file, 'utf8'), contents);
    } finally {
      failure.mock.restore();
    }

    closeConnection();
    await initializeDatabase();
    assert.equal(sessionsDb.getSessionById('source'), null);
    assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, file);
    assert.equal((await sessionSynchronizerService.synchronizeProviderFile('codex', file)).indexed, false);
    assert.equal(sessionsDb.getSessionById('source'), null);

    const childFile = path.join(nativeSessions, 'rollout-child.jsonl');
    await writeFile(childFile, JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'child', cwd: workspacePath,
        history_base: { thread_id: 'source', end_byte_offset: Buffer.byteLength(contents) },
      },
    }) + '\n');
    assert.equal(await retryPendingTranscriptErasures(), false);
    assert.equal(await readFile(file, 'utf8'), contents);
    assert.equal(sessionsDb.getSessionById('child'), null);

    await rm(childFile);
    assert.equal(await retryPendingTranscriptErasures(), true);
    assert.deepEqual(sessionsDb.getPendingTranscriptErasures(), []);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.equal(await retryPendingTranscriptErasures(), true);
  });
});

test('a pending erasure leaves a replacement transcript at the original path intact', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const file = path.join(workspacePath, 'session.jsonl');
    await writeFile(file, 'original transcript');
    sessionsDb.createSession('session', 'claude', workspacePath, 'Session', undefined, undefined, file);
    const unlink = fs.unlinkSync;
    const failure = t.mock.method(fs, 'unlinkSync', (target: Parameters<typeof unlink>[0]) => {
      if (path.basename(String(target)) !== path.basename(file)) return unlink(target);
      throw Object.assign(new Error('temporary erasure failure'), { code: 'EACCES' });
    });
    try {
      const response = await fetch(`${baseUrl}/api/providers/sessions/session?force=true`, { method: 'DELETE' });
      assert.equal((await response.json() as SessionRemovalErrorResponse).error.code, 'SESSION_REMOVAL_CLEANUP_FAILED');
    } finally {
      failure.mock.restore();
    }

    await rm(file);
    await writeFile(file, 'replacement transcript');
    assert.equal(await retryPendingTranscriptErasures(), false);
    assert.equal(await readFile(file, 'utf8'), 'replacement transcript');
    assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, file);
  });
});


test('root-only deletion rejects a stale preview token and leaves descendants untouched', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const endpoint = `${baseUrl}/api/providers/sessions/root`;
    await mkdir(workspacePath);
    const original = path.join(workspacePath, 'root.jsonl');
    const replacement = path.join(workspacePath, 'replacement.jsonl');
    const child = path.join(workspacePath, 'child.jsonl');
    await writeFile(original, 'original');
    await writeFile(replacement, 'replacement');
    await writeFile(child, 'child');
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root', undefined, undefined, original);
    sessionsDb.createForkedSession({
      sessionId: 'child', forkedFromSessionId: 'root', provider: 'claude', projectPath: workspacePath,
      providerSessionId: 'child-native', jsonlPath: child, customName: 'Child', model: null, effort: null,
    });

    const getScope = async () => {
      const response = await fetch(`${endpoint}/removal?force=true`);
      assert.equal(response.status, 200);
      const { data } = await response.json() as SessionRemovalPreviewResponse;
      assert.equal(data.sessionCount, 2);
      return data.scope;
    };
    const request = (scope: string) => fetch(
      `${endpoint}?force=true&includeDescendants=false&expectedScope=${scope}`, { method: 'DELETE' },
    );
    const oldScope = await getScope();
    sessionsDb.repointSessionToProviderSession('root', { providerSessionId: 'root-native', jsonlPath: replacement });

    const stale = await request(oldScope);
    assert.equal(stale.status, 409);
    const { error } = await stale.json() as SessionRemovalErrorResponse;
    assert.equal(error.code, 'SESSION_REMOVAL_SCOPE_CHANGED');
    assert.equal(sessionsDb.getSessionById('root')?.jsonl_path, replacement);
    assert.equal(await readFile(original, 'utf8'), 'original');
    assert.equal(await readFile(replacement, 'utf8'), 'replacement');

    const confirmed = await request(await getScope());
    assert.equal(confirmed.status, 200);
    const { data } = await confirmed.json() as SessionRemovalResponse;
    assert.deepEqual(data.sessionIds, ['root']);
    assert.equal(sessionsDb.getSessionById('root'), null);
    await assert.rejects(readFile(replacement), { code: 'ENOENT' });
    assert.ok(sessionsDb.getSessionById('child'));
    assert.equal(await readFile(child, 'utf8'), 'child');
  });
});

test('session removal rejects repeated and malformed explicit Boolean queries', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root');
    for (const query of ['includeDescendants=true&includeDescendants=false', 'includeDescendants=', 'includeDescendants[x]=true']) {
      const response = await fetch(`${baseUrl}/api/providers/sessions/root?force=true&${query}&expectedScope=${'a'.repeat(64)}`, { method: 'DELETE' });
      assert.equal(response.status, 400);
      assert.ok(sessionsDb.getSessionById('root'));
    }
  });
});

test('zero-byte Codex history retains the direct source but not its ancestors', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const meta = (payload: unknown) => JSON.stringify({ type: 'session_meta', payload }) + '\n';
    for (const [id, payload] of [
      ['a', { id: 'a' }],
      // A Unicode line separator inside metadata must not hide the source from the removal scan.
      ['b', { id: 'b', cwd: '/project\u2028name', history_base: { thread_id: 'a', end_byte_offset: 1 } }],
      ['c', { id: 'c', history_base: { thread_id: 'b', end_byte_offset: 0 } }],
    ] as const) {
      const file = path.join(workspacePath, `${id}.jsonl`);
      await writeFile(file, meta(payload));
      sessionsDb.createSession(id, 'codex', workspacePath, id, undefined, undefined, file);
    }
    const a = await fetch(`${baseUrl}/api/providers/sessions/a/removal?force=true`);
    const { data: aPreview } = await a.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(aPreview.singleBlockers.map((s) => s.sessionId), ['b']);
    const b = await fetch(`${baseUrl}/api/providers/sessions/b/removal?force=true`);
    const { data: bPreview } = await b.json() as SessionRemovalPreviewResponse;
    assert.deepEqual(bPreview.singleBlockers.map((s) => s.sessionId), ['c']);
    for (const boundary of [1, Buffer.byteLength(await readFile(path.join(workspacePath, 'b.jsonl')))]) {
      await writeFile(path.join(workspacePath, 'c.jsonl'), meta({ id: 'c', history_base: { thread_id: 'b', end_byte_offset: boundary } }));
      const response = await fetch(`${baseUrl}/api/providers/sessions/a/removal?force=true`);
      const { data } = await response.json() as SessionRemovalPreviewResponse;
      assert.deepEqual(data.singleBlockers.map((s) => s.sessionId), boundary === 1 ? ['b'] : ['b', 'c']);
    }
  });
});

test('active removal IDs reflect a child restored during the awaited history scan', async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const file = path.join(workspacePath, 'root.jsonl');
    const childFile = path.join(workspacePath, 'child.jsonl');
    await writeFile(file, '{}');
    await writeFile(childFile, '{}');
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, file);
    sessionsDb.createForkedSession({ sessionId: 'child', forkedFromSessionId: 'root', provider: 'codex',
      projectPath: workspacePath, providerSessionId: 'child-native', jsonlPath: childFile, customName: 'Child', model: null, effort: null });
    sessionsDb.updateSessionIsArchived('child', true);
    const preview = await sessionsService.getSessionRemovalPreview('root', true);
    const stat = fsp.stat;
    let restoredDuringScan = false;
    t.mock.method(fsp, 'stat', async (...args: Parameters<typeof stat>) => {
      const value = await stat(...args);
      if (args[0] === file && !restoredDuringScan) {
        restoredDuringScan = true;
        sessionsDb.updateSessionIsArchived('child', false);
      }
      return value;
    });
    const removed = await sessionsService.deleteOrArchiveSessionById('root', {
      force: true, deletedFromDisk: true, includeDescendants: true, expectedScope: preview.scope,
    });
    assert.equal(restoredDuringScan, true);
    assert.deepEqual(new Set(removed.activeSessionIds), new Set(['root', 'child']));
  });
});

test('Codex erasure preserves a source when retained history changes before unlink', async (t) => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const source = path.join(workspacePath, 'source.jsonl');
    const retained = path.join(workspacePath, 'retained.jsonl');
    writeFileSync(source, '{}');
    writeFileSync(retained, '{}');
    sessionsDb.createSession('source', 'codex', workspacePath, 'Source', undefined, undefined, source);
    sessionsDb.createSession('retained', 'codex', workspacePath, 'Retained', undefined, undefined, retained);

    const lstat = fs.lstatSync;
    let changed = false;
    const replaceDuringErasure = t.mock.method(fs, 'lstatSync', (file: Parameters<typeof lstat>[0], options?: unknown) => {
      const result = Reflect.apply(lstat, fs, [file, options]) as ReturnType<typeof lstat>;
      if (file === source && sessionsDb.getPendingTranscriptErasures().length && !changed) {
        // The retry reads the target once before scanning and again before unlink.
        if (replaceDuringErasure.mock.calls.filter((call) => call.arguments[0] === source).length >= 3) {
          changed = true;
          writeFileSync(retained, JSON.stringify({ type: 'session_meta', payload: {
            history_base: { thread_id: 'source', end_byte_offset: 2 },
          } }) + '\n');
        }
      }
      return result;
    });
    const response = await fetch(`${baseUrl}/api/providers/sessions/source?force=true`, { method: 'DELETE' });
    assert.equal(changed, true);
    assert.equal(response.status, 500);
    assert.equal((await response.json() as SessionRemovalErrorResponse).error.code, 'SESSION_REMOVAL_CLEANUP_FAILED');
    assert.equal(await readFile(source, 'utf8'), '{}');
    assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, source);
  });
});

test('failed removal remains retryable after the database reopens', async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const file = path.join(workspacePath, 'erasure.jsonl');
    await writeFile(file, 'original transcript');
    sessionsDb.createSession('erase', 'codex', workspacePath, 'Erase', undefined, undefined, file);
    const locked = () => Object.assign(new Error('transient erasure failure'), { code: 'EACCES' });
    const unlink = fs.unlinkSync;
    const unlinkAsync = fsp.unlink;
    const syncFailure = t.mock.method(fs, 'unlinkSync', (target: Parameters<typeof unlink>[0]) => {
      if (path.basename(String(target)) === 'erasure.jsonl') throw locked();
      return unlink(target);
    });
    const asyncFailure = t.mock.method(fsp, 'unlink', async (target: Parameters<typeof unlinkAsync>[0]) => {
      if (String(target).startsWith(`${file}.cloudcli-remove-`)) throw locked();
      return unlinkAsync(target);
    });
    try {
      await assert.rejects(sessionsService.deleteOrArchiveSessionById('erase', { force: true, deletedFromDisk: true }),
        (error: unknown) => error instanceof AppError && error.code === 'SESSION_REMOVAL_CLEANUP_FAILED');
      assert.equal(sessionsDb.getSessionById('erase'), null);
      closeConnection();
      await initializeDatabase();
      const queue = getConnection().prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_transcript_erasures'",
      ).get();
      assert.ok(queue, 'A committed removal must retain an erasure queue across database reopen');
      assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, file);
      assert.equal(await readFile(file, 'utf8'), 'original transcript');
    } finally {
      syncFailure.mock.restore();
      asyncFailure.mock.restore();
    }
    const { retryPendingTranscriptErasures } = await import('@/modules/providers/services/transcript-erasure.service.js');
    assert.equal(await retryPendingTranscriptErasures(), true);
    assert.deepEqual(sessionsDb.getPendingTranscriptErasures(), []);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });
});

test('forced branch deletion rejects a transcript attached during history scanning', async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const root = path.join(workspacePath, 'root.jsonl');
    const child = path.join(workspacePath, 'child.jsonl');
    const anchor = path.join(workspacePath, 'anchor.jsonl');
    const retained = path.join(workspacePath, 'retained.jsonl');
    const entry = JSON.stringify({ type: 'session_meta', payload: {
      history_base: { thread_id: 'anchor', end_byte_offset: 2 },
    } }) + '\n';
    await Promise.all([writeFile(root, '{}'), writeFile(child, '{}'), writeFile(anchor, '{}'), writeFile(retained, entry)]);
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, root);
    sessionsDb.createSession('anchor', 'codex', workspacePath, 'Anchor', undefined, undefined, anchor);
    sessionsDb.createSession('retained', 'codex', workspacePath, 'Retained', undefined, undefined, retained);
    sessionsDb.createForkedSession({ sessionId: 'child', forkedFromSessionId: 'root', provider: 'codex',
      projectPath: workspacePath, providerSessionId: 'child-native', jsonlPath: '', customName: 'Child', model: null, effort: null });
    const preview = await sessionsService.getSessionRemovalPreview('root', true);

    const stat = fsp.stat;
    let attached = false;
    t.mock.method(fsp, 'stat', async (...args: Parameters<typeof stat>) => {
      if (args[0] === anchor && !attached) {
        attached = true;
        sessionsDb.repointSessionToProviderSession('child', { providerSessionId: 'child-native', jsonlPath: child });
      }
      return stat(...args);
    });
    await assert.rejects(sessionsService.deleteOrArchiveSessionById('root', {
      force: true, deletedFromDisk: true, includeDescendants: true, expectedScope: preview.scope,
    }), (error: unknown) => error instanceof AppError && error.code === 'SESSION_REMOVAL_SCOPE_CHANGED');
    assert.equal(attached, true);
    assert.ok(sessionsDb.getSessionById('root'));
    assert.equal(sessionsDb.getSessionById('child')?.jsonl_path, child);
    assert.equal(await readFile(root, 'utf8'), '{}');
    assert.equal(await readFile(child, 'utf8'), '{}');
  });
});


test('unresolvable Codex history defers erasure while archiving remains available', async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    const storage = path.join(workspacePath, 'sessions');
    await mkdir(storage, { recursive: true });
    const rootFile = path.join(storage, 'rollout-root.jsonl');
    const retainedFile = path.join(storage, 'rollout-retained.jsonl');
    await writeFile(rootFile, '{}');
    await writeFile(retainedFile, JSON.stringify({ type: 'session_meta', payload: {
      history_base: { thread_id: 'unindexed', end_byte_offset: 100 },
    } }));
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, rootFile);
    sessionsDb.createSession('retained', 'codex', workspacePath, 'Retained', undefined, undefined, retainedFile);
    const readdir = fsp.readdir;
    t.mock.method(fsp, 'readdir', ((...args: Parameters<typeof fsp.readdir>) => {
      if (String(args[0]).endsWith('archived_sessions')) throw Object.assign(new Error('transient read failure'), { code: 'EACCES' });
      return readdir(...args);
    }) as typeof fsp.readdir);
    await assert.rejects(sessionsService.deleteOrArchiveSessionById('root', { force: true, deletedFromDisk: true }),
      (error: unknown) => error instanceof AppError && error.code === 'SESSION_HISTORY_UNVERIFIED');
    assert.ok(await readFile(rootFile));
    assert.equal((await sessionsService.deleteOrArchiveSessionById('root')).action, 'archived');
  });
});

test('history dependency lookup follows the canonical tree of a symlinked retained rollout', async () => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    const a = path.join(workspacePath, 'home-a', 'sessions');
    const b = path.join(workspacePath, 'home-b', 'sessions');
    await mkdir(a, { recursive: true }); await mkdir(b, { recursive: true });
    const meta = (thread?: string) => JSON.stringify({ type: 'session_meta', payload: {
      ...(thread ? { history_base: { thread_id: thread, end_byte_offset: 4096 } } : {}),
    } }) + '\n';
    const root = path.join(b, 'rollout-root.jsonl');
    const intermediate = path.join(b, 'rollout-middle.jsonl');
    const retained = path.join(b, 'rollout-retained.jsonl');
    const alias = path.join(a, 'rollout-retained.jsonl');
    await writeFile(root, meta()); await writeFile(intermediate, meta('root')); await writeFile(retained, meta('middle'));
    await fsp.symlink(retained, alias);
    sessionsDb.createSession('root', 'codex', workspacePath, 'Root', undefined, undefined, root);
    sessionsDb.createSession('retained', 'codex', workspacePath, 'Retained', undefined, undefined, alias);
    await assert.rejects(sessionsService.deleteOrArchiveSessionById('root', { force: true, deletedFromDisk: true }),
      (error: unknown) => error instanceof AppError && error.code === 'SESSION_HISTORY_IN_USE');
    assert.ok(await readFile(root));
  });
});

test('requested disk erasure preserves the session when its transcript storage is unavailable', async () => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    const original = path.join(workspacePath, 'mount', 'root.jsonl');
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root', undefined, undefined, original);
    await assert.rejects(sessionsService.deleteOrArchiveSessionById('root', { force: true, deletedFromDisk: true }),
      (error: unknown) => error instanceof AppError && error.code === 'SESSION_TRANSCRIPT_STORAGE_UNVERIFIED');
    assert.ok(sessionsDb.getSessionById('root'));
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, 'transcript returned');
    await sessionsService.deleteOrArchiveSessionById('root', { force: true, deletedFromDisk: true });
    assert.equal(sessionsDb.getSessionById('root'), null);
  });
});

test('branch removal refuses provider background work after the foreground turn ends', async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    sessionsDb.createSession('root', 'claude', workspacePath, 'Root');
    sessionsDb.createForkedSession({ sessionId: 'child', forkedFromSessionId: 'root', provider: 'claude',
      projectPath: workspacePath, providerSessionId: 'child-native', jsonlPath: '', customName: 'Child', model: null, effort: null });
    const original = providerRegistry.resolveProvider('claude');
    t.mock.method(original.runtime as Required<Pick<typeof original.runtime, 'listBackgroundWork'>>, 'listBackgroundWork', () => [{ sessionId: 'child', tasks: [] }]);
    try {
      const preview = await sessionsService.getSessionRemovalPreview('root', false);
      await assert.rejects(sessionsService.deleteOrArchiveSessionById('root', {
        includeDescendants: true, expectedScope: preview.scope,
      }), (error: unknown) => error instanceof AppError && error.code === 'SESSION_BUSY');
      assert.equal(sessionsDb.getSessionById('child')?.isArchived, 0);
    } finally { t.mock.restoreAll(); }
  });
});

test('erasure cannot unlink a replacement in a swapped directory', { skip: process.platform !== 'linux' }, async (t) => {
  await withProviderServer(async (_baseUrl, workspacePath) => {
    await mkdir(workspacePath);
    const file = path.join(workspacePath, 'erasure.jsonl');
    const parked = `${workspacePath}-original`;
    await writeFile(file, 'original');
    sessionsDb.createSession('erase', 'codex', workspacePath, 'Erase', undefined, undefined, file);
    const unlink = fs.unlinkSync;
    let swapped = false;
    const swap = t.mock.method(fs, 'unlinkSync', (target: Parameters<typeof unlink>[0]) => {
      if (path.basename(String(target)) === 'erasure.jsonl' && !swapped) {
        swapped = true;
        renameSync(workspacePath, parked);
        mkdirSync(workspacePath);
        writeFileSync(file, 'replacement');
      }
      unlink(target);
    });
    try {
      await assert.rejects(sessionsService.deleteOrArchiveSessionById('erase', { force: true, deletedFromDisk: true }),
        (error: unknown) => error instanceof AppError && error.code === 'SESSION_REMOVAL_CLEANUP_FAILED');
      assert.equal(swapped, true);
      assert.equal(await readFile(file, 'utf8'), 'replacement');
      assert.equal(sessionsDb.getPendingTranscriptErasures()[0]?.path, file);
      swap.mock.restore();
      await rm(workspacePath, { recursive: true });
      await fsp.rename(parked, workspacePath);
      assert.equal(await retryPendingTranscriptErasures(), true);
      assert.deepEqual(sessionsDb.getPendingTranscriptErasures(), []);
    } finally {
      await rm(parked, { recursive: true, force: true });
    }
  });
});

test('a custom model id may contain spaces, but no other whitespace', async () => {
  await withProviderServer(async (baseUrl) => {
    const postModel = async (id: string) => {
      const response = await fetch(`${baseUrl}/api/providers/claude/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway model', id }),
      });
      return {
        status: response.status,
        payload: await response.json() as { error?: { code: string } },
      };
    };

    // The name an OpenAI-compatible gateway lists is the name it accepts.
    const created = await postModel('Claude Sonnet 5.5');
    assert.equal(created.status, 201);

    const catalogResponse = await fetch(`${baseUrl}/api/providers/claude/models`);
    const catalogPayload = await catalogResponse.json() as {
      data: { models: { OPTIONS: Array<{ value: string }> } };
    };
    assert.ok(catalogPayload.data.models.OPTIONS.some((option) => option.value === 'Claude Sonnet 5.5'));

    for (const brokenId of ['two\nlines', 'tab\tseparated', 'no\u00a0break']) {
      const refused = await postModel(brokenId);
      assert.equal(refused.status, 400, JSON.stringify(brokenId));
      assert.equal(refused.payload.error?.code, 'INVALID_MODEL_ID');
    }
  });
});
