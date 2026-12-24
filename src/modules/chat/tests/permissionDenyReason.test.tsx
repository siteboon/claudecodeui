import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * A denied tool call used to tell Claude only "User denied tool use" (#1350):
 * the prompt had no place to say what to do instead, so the agent guessed.
 * The denial's message is what Claude reads as the result of the tool call.
 */

type Decision = { ids: string | string[]; decision: Record<string, unknown> };

const renderBanner = (requests: PendingPermissionRequest[], providerLabel?: string) => {
  const decisions: Decision[] = [];
  render(
    <PermissionRequestsBanner
      pendingPermissionRequests={requests}
      providerLabel={providerLabel}
      handlePermissionDecision={(ids, decision) => decisions.push({ ids, decision })}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return decisions;
};

const claudeRequest: PendingPermissionRequest = {
  requestId: 'req-1',
  toolName: 'Bash',
  input: { command: 'rm -rf build' },
};

const opencodeRequest: PendingPermissionRequest = {
  requestId: 'per_1',
  toolName: 'bash',
  input: { command: 'git status', patterns: ['git status'] },
  context: { patterns: ['git status'], always: ['git status *'] },
};

const REASON_FIELD = 'Tell Claude what to do instead (optional)';

describe('denying a tool with a reason', () => {
  it('sends what the user typed with the denial', () => {
    const decisions = renderBanner([claudeRequest], 'Claude');

    fireEvent.change(screen.getByLabelText(REASON_FIELD), {
      target: { value: '  don\'t delete it, run "npm run clean" <instead>  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    expect(decisions).toEqual([
      {
        ids: 'req-1',
        decision: {
          allow: false,
          message: 'User denied tool use and said: don\'t delete it, run "npm run clean" <instead>',
        },
      },
    ]);
  });

  it('denies with Enter in the field', () => {
    const decisions = renderBanner([claudeRequest], 'Claude');
    const field = screen.getByLabelText(REASON_FIELD);

    // An empty Enter is not a decision.
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(decisions).toEqual([]);

    fireEvent.change(field, { target: { value: 'use the staging database' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    expect(decisions.map((entry) => entry.decision.message)).toEqual([
      'User denied tool use and said: use the staging database',
    ]);
  });

  it('does not deny on the Enter that picks an IME candidate', () => {
    const now = vi.spyOn(performance, 'now');
    try {
      const decisions = renderBanner([claudeRequest], 'Claude');
      const field = screen.getByLabelText(REASON_FIELD);
      fireEvent.change(field, { target: { value: 'ステージングを使って' } });

      // Chrome and Firefox: the confirming Enter arrives while composing.
      now.mockReturnValue(1_000);
      fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
      expect(decisions).toEqual([]);

      // Safari: the composition has ended by the time that Enter arrives.
      fireEvent.compositionEnd(field);
      now.mockReturnValue(1_002);
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(decisions).toEqual([]);

      // An Enter of its own, pressed afterwards, is the decision.
      now.mockReturnValue(1_400);
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(decisions.map((entry) => entry.decision.message)).toEqual([
        'User denied tool use and said: ステージングを使って',
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the plain denial when nothing was typed', () => {
    const decisions = renderBanner([claudeRequest], 'Claude');

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    expect(decisions).toEqual([{ ids: 'req-1', decision: { allow: false, message: 'User denied tool use' } }]);
  });

  it('does not send the typed text with an approval', () => {
    const decisions = renderBanner([claudeRequest], 'Claude');

    fireEvent.change(screen.getByLabelText(REASON_FIELD), { target: { value: 'never mind' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

    expect(decisions).toEqual([{ ids: 'req-1', decision: { allow: true } }]);
  });

  it('keeps each prompt\'s reason to itself', () => {
    const decisions = renderBanner([claudeRequest, { ...claudeRequest, requestId: 'req-2', toolName: 'WebSearch' }], 'Claude');
    const [first] = screen.getAllByLabelText(REASON_FIELD);

    fireEvent.change(first, { target: { value: 'not this one' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Deny' })[1]);

    expect(decisions).toEqual([{ ids: 'req-2', decision: { allow: false, message: 'User denied tool use' } }]);
  });

  it('offers no reason field where the agent would not read it', () => {
    // OpenCode rejects without a message, and a rejection ends its turn.
    const decisions = renderBanner([opencodeRequest], 'OpenCode');

    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(decisions).toEqual([{ ids: 'per_1', decision: { allow: false, message: 'User denied tool use' } }]);
  });
});
