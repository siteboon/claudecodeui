import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { PendingPermissionRequest } from '@/shared/types';

/**
 * The "Other..." field of an AskUserQuestion prompt takes a typed answer, and
 * Enter there moves on to the next question or submits on the last one. With a
 * Japanese, Chinese or Korean IME the first Enter only confirms the conversion,
 * so it must not hand a half-typed answer to the agent.
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const { AskUserQuestionPanel } = await import(
  '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel'
);

const QUESTION = 'Which name should the project use?';

const request: PendingPermissionRequest = {
  requestId: 'request-1',
  toolName: 'AskUserQuestion',
  input: {
    questions: [{ question: QUESTION, options: [{ label: 'Keep the current name' }] }],
  },
};

function openOtherAnswer() {
  const onDecision = vi.fn();
  render(<AskUserQuestionPanel request={request} onDecision={onDecision} />);
  fireEvent.click(screen.getByText('Other...'));
  const input = screen.getByPlaceholderText('chat:misc.typeAnswer') as HTMLInputElement;
  return { onDecision, input };
}

test('Enter that only confirms an IME candidate does not submit the answer', () => {
  const { onDecision, input } = openOtherAnswer();

  fireEvent.change(input, { target: { value: '日本語' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

  assert.equal(onDecision.mock.calls.length, 0);
  assert.equal(input.value, '日本語');
});

test('Safari: the confirming Enter (keyCode 229, isComposing false) does not submit either', () => {
  const { onDecision, input } = openOtherAnswer();

  fireEvent.change(input, { target: { value: '日本語' } });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });

  assert.equal(onDecision.mock.calls.length, 0);
  assert.equal(input.value, '日本語');
});

test('a plain Enter after the conversion submits the typed answer', () => {
  const { onDecision, input } = openOtherAnswer();

  fireEvent.change(input, { target: { value: '日本語' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter' });

  assert.deepEqual(onDecision.mock.calls, [[
    'request-1',
    { allow: true, updatedInput: { ...(request.input as object), answers: { [QUESTION]: '日本語' } } },
  ]]);
});
