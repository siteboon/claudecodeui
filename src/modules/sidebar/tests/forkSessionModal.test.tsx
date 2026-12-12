import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import ForkSessionModal from '@/modules/sidebar/modals/ForkSessionModal';
import type { SessionForkOptions, SessionWithProvider } from '@/shared/types';

const requests = vi.hoisted(() => ({ fork: vi.fn(), preview: vi.fn(), models: vi.fn(), capabilities: vi.fn() }));
vi.mock('@/shared/api', () => ({
  api: { forkSession: requests.fork, previewSessionFork: requests.preview,
    providers: { models: requests.models, capabilities: requests.capabilities } },
  readApiErrorMessage: (body: { error?: { message?: string } }) => body.error?.message || null,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, fallback: string | { defaultValue?: string }) => typeof fallback === 'string' ? fallback : fallback?.defaultValue || key,
}) }));

const SOURCE: SessionWithProvider = { id: 'planning', summary: 'Planning session', __provider: 'claude', __projectId: 'project-1' };
const response = (data: unknown, status = 200) => new Response(JSON.stringify(status === 200 ? { success: true, data } : { success: false, error: { message: String(data) } }), { status });
const agents = [
  { provider: 'claude', supportsSessionForking: true, supportsContextForking: true, permissionModes: ['plan', 'default', 'acceptEdits'] },
  { provider: 'codex', supportsSessionForking: true, supportsContextForking: true, permissionModes: ['default', 'acceptEdits'] },
  { provider: 'cursor', supportsContextForking: true, permissionModes: ['default', 'plan'] },
];

beforeEach(() => {
  Object.values(requests).forEach((request) => request.mockReset());
  requests.capabilities.mockImplementation(async () => response({ providers: agents }));
  requests.models.mockImplementation(async (provider: string) => response({ models: { DEFAULT: `${provider}-high`, OPTIONS: [{ value: `${provider}-high`, label: `${provider} High` }, { value: `${provider}-low`, label: `${provider} Low` }] } }));
  requests.preview.mockImplementation(async (_id: string, options: SessionForkOptions) => response({
    targetProvider: options.targetProvider, model: options.model || `${options.targetProvider}-high`,
    permissionMode: options.permissionMode || (options.targetProvider === 'claude' ? 'plan' : 'default'),
    mode: options.targetProvider === 'claude' ? 'native' : 'context', contextText: 'Approved plan: change parser.ts and run tests.',
    truncated: false, messageCount: 2, historyDigest: 'a'.repeat(64),
  }));
  requests.fork.mockResolvedValue(response({ sessionId: 'execution', provider: 'codex', projectPath: '/project', sessionName: 'Execution', draftText: 'Approved plan' }));
});

async function open(onCreated = vi.fn(), onClose = vi.fn()) {
  render(<ForkSessionModal source={SOURCE} onCreated={onCreated} onClose={onClose} />);
  await waitFor(() => assert.equal((screen.getByRole('button', { name: 'Create fork' }) as HTMLButtonElement).disabled, false));
  return { onCreated, onClose };
}

async function chooseAgent(provider: string) {
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: provider } });
  await waitFor(() => {
    assert.equal((screen.getByLabelText('Model') as HTMLSelectElement).value, `${provider}-high`);
    assert.equal((screen.getByRole('button', { name: 'Create fork' }) as HTMLButtonElement).disabled, false);
  });
}

test('opening defaults to the source agent/model and does not create or run a session', async () => {
  const { onClose } = await open();
  assert.equal((screen.getByLabelText('Agent') as HTMLSelectElement).value, 'claude');
  assert.equal((screen.getByLabelText('Session name') as HTMLInputElement).value, 'Planning session (fork)');
  assert.equal(screen.queryByLabelText('Context preview'), null);
  assert.equal(requests.fork.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  assert.equal(onClose.mock.calls.length, 1);
});

test('switching agents chooses that agents model and compatible permissions', async () => {
  await open(); await chooseAgent('codex');
  assert.equal((screen.getByLabelText('Permissions') as HTMLSelectElement).value, 'default');
  assert.match((screen.getByLabelText('Context preview') as HTMLTextAreaElement).value, /Approved plan/);
});

test('edited context and model survive review and reach the fork request exactly once', async () => {
  const { onCreated } = await open(); await chooseAgent('codex');
  fireEvent.change(screen.getByLabelText('Context preview'), { target: { value: 'Reviewed plan. Keep the API stable.' } });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'codex-low' } });
  await waitFor(() => assert.equal((screen.getByRole('button', { name: 'Create fork' }) as HTMLButtonElement).disabled, false));
  fireEvent.click(screen.getByRole('button', { name: 'Create fork' }));
  await waitFor(() => assert.equal(onCreated.mock.calls.length, 1));
  const [id, body] = requests.fork.mock.calls[0];
  assert.equal(id, 'planning'); assert.equal(body.targetProvider, 'codex'); assert.equal(body.model, 'codex-low');
  assert.equal(body.contextText, 'Reviewed plan. Keep the API stable.'); assert.equal(body.expectedHistoryDigest, 'a'.repeat(64));
});

test('edited context cannot adopt a changed history digest during model revalidation', async () => {
  await open(); await chooseAgent('codex');
  fireEvent.change(screen.getByLabelText('Context preview'), { target: { value: 'Edits based on the original history.' } });
  const original = requests.preview.getMockImplementation()!;
  requests.preview.mockImplementation(async (id: string, options: SessionForkOptions) => {
    const result = await original(id, options);
    const payload = await result.json();
    return response({ ...payload.data, contextText: 'New history after context was cleared.', historyDigest: 'b'.repeat(64) });
  });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'codex-low' } });
  await waitFor(() => assert.match(screen.getByRole('alert').textContent!, /source.*changed/i));
  assert.equal((screen.getByLabelText('Context preview') as HTMLTextAreaElement).value, 'Edits based on the original history.');
  assert.equal((screen.getByRole('button', { name: 'Create fork' }) as HTMLButtonElement).disabled, true);
  assert.equal(requests.fork.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }));
  await waitFor(() => assert.equal((screen.getByLabelText('Context preview') as HTMLTextAreaElement).value, 'New history after context was cleared.'));
  fireEvent.click(screen.getByRole('button', { name: 'Create fork' }));
  await waitFor(() => assert.equal(requests.fork.mock.calls.length, 1));
  assert.equal(requests.fork.mock.calls[0][1].expectedHistoryDigest, 'b'.repeat(64));
});

test('a duplicate submit is ignored and creation failure keeps the reviewed draft', async () => {
  let finish!: (value: Response) => void;
  requests.fork.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  await open(); await chooseAgent('codex');
  const form = screen.getByLabelText('Context preview').closest('form')!;
  fireEvent.submit(form); fireEvent.submit(form);
  assert.equal(requests.fork.mock.calls.length, 1);
  await act(async () => finish(response('Temporary write failure', 500)));
  assert.match(screen.getByRole('alert').textContent!, /Temporary write failure/);
  assert.match((screen.getByLabelText('Context preview') as HTMLTextAreaElement).value, /Approved plan/);
  assert.equal((screen.getByRole('button', { name: 'Create fork' }) as HTMLButtonElement).disabled, false);
});

test('a late catalog response cannot replace the newly selected agents model', async () => {
  const original = requests.models.getMockImplementation()!;
  let finish!: (value: Response) => void;
  requests.models.mockImplementation((provider: string) => provider === 'codex' ? new Promise<Response>((resolve) => { finish = resolve; }) : original(provider));
  await open();
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'codex' } });
  await waitFor(() => assert.equal(typeof finish, 'function'));
  await chooseAgent('cursor');
  await act(async () => finish(response({ models: { DEFAULT: 'codex-high', OPTIONS: [{ value: 'codex-high', label: 'Late Codex' }] } })));
  assert.equal((screen.getByLabelText('Agent') as HTMLSelectElement).value, 'cursor');
  assert.equal((screen.getByLabelText('Model') as HTMLSelectElement).value, 'cursor-high');
});
