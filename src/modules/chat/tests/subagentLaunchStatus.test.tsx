import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

import { i18n } from '@/modules/i18n';
import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import { SubagentPanel } from '@/modules/chat/tools/SubagentPanel';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import type { LiveTaskStatus, SubagentInfo, ToolResult } from '@/shared/types';

const createDiff = createCachedDiffCalculator();

const render = (toolResult: ToolResult | null, subagent?: SubagentInfo, taskStatus?: LiveTaskStatus) =>
  renderToStaticMarkup(
    React.createElement(SubagentPanel, {
      toolInput: JSON.stringify({ subagent_type: 'Explore', description: 'Survey the repo' }, null, 2),
      toolResult,
      subagent,
      taskStatus,
      createDiff,
    }),
  );

/**
 * A live run never goes through the history reader, so the card has no
 * `subagent` metadata to read a status off — it falls back to the tool result.
 * For a background agent that result is only the launch acknowledgement, which
 * lands about a second after the Agent call, so the fallback used to flip the
 * card to "done" while the agent was still working.
 */
describe('a background agent card at the moment it launches', () => {
  it('stays running when only the async launch acknowledgement has arrived', () => {
    const markup = render({
      content: 'Async agent launched successfully. agentId: internal bookkeeping',
      isError: false,
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' },
    });

    expect(markup).toContain('running');
    expect(markup).not.toContain('done');
  });

  it('settles a synchronous agent as soon as its result arrives', () => {
    const markup = render({
      content: 'The repo has two packages.',
      isError: false,
      toolUseResult: { agentId: 'a1' },
    });

    expect(markup).toContain('done');
    expect(markup).not.toContain('running');
  });

  it('defers to the status the server reports once it has one', () => {
    const markup = render(
      {
        content: 'The repo has two packages.',
        isError: false,
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' },
      },
      { id: 'a1', status: 'completed' },
    );

    expect(markup).toContain('done');
    expect(markup).not.toContain('running');
  });

  it('shows a background agent whose run ended before it reported as having no result', () => {
    // Neither outcome is true here: the agent did not finish, and it is not
    // still working either — the process it ran in is gone. A spinner would
    // promise a result that is never coming; a check mark would claim one
    // that never arrived.
    const markup = render(
      {
        content: '',
        isError: false,
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' },
      },
      { id: 'a1', status: 'stopped' },
    );

    expect(markup).toContain('no result');
    expect(markup).toContain('title="The run ended before this agent reported back"');
    expect(markup).not.toContain('running');
    expect(markup).not.toContain('done');
    expect(markup).not.toContain('lucide-circle-check');
  });

  it('settles from the live stream\'s task events before history reloads', () => {
    // Mid-run there is no `subagent` yet — that comes from the history reader
    // — but the SDK reports on the task as it goes, and its notification is
    // the outcome the card was waiting for.
    const launch: ToolResult = {
      content: 'Async agent launched successfully. agentId: internal bookkeeping',
      isError: false,
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' },
    };

    expect(render(launch, undefined, { status: 'running', usage: { totalTokens: 1, toolUses: 3, durationMs: 1 } })).toContain('running');
    expect(render(launch, undefined, { status: 'completed', summary: 'Agent "Survey the repo" finished' })).toContain('done');
    expect(render(launch, undefined, { status: 'failed' })).toContain('failed');
    expect(render(launch, undefined, { status: 'stopped' })).toContain('no result');
  });
});

it('uses the selected language for both result headings', async () => {
  const french = i18n.cloneInstance({ lng: 'fr' });
  await french.changeLanguage('fr');

  const renderResult = (isError: boolean) => renderToStaticMarkup(
    <I18nextProvider i18n={french}>
      <TranscriptRenderContext.Provider value={{ isExporting: true }}>
        <SubagentPanel
          toolInput={{}}
          subagent={{ id: 'child', status: isError ? 'failed' : 'completed' }}
          toolResult={{ content: 'Recorded child outcome.', isError }}
          createDiff={createDiff}
        />
      </TranscriptRenderContext.Provider>
    </I18nextProvider>,
  );

  expect(renderResult(true)).toContain('>Erreur<');
  const success = renderResult(false);
  expect(success).toContain(">Résultat de l&#x27;outil<");
  expect(success).toContain('Recorded child outcome.');
});

it('shows the failed status without inventing detail for an empty error result', () => {
  const markup = renderToStaticMarkup(
    <TranscriptRenderContext.Provider value={{ isExporting: true }}>
      <SubagentPanel
        toolInput={{}}
        subagent={{ id: 'child', status: 'failed' }}
        toolResult={{ content: '', isError: true }}
        createDiff={createDiff}
      />
    </TranscriptRenderContext.Provider>,
  );

  expect(markup).toContain('failed');
  expect(markup).not.toContain('>Error<');
  expect(markup).not.toContain('>Tool Result<');
});
