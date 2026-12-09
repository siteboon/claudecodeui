import assert from 'node:assert/strict';

import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, it, vi } from 'vitest';

import type { Plugin } from '@/shared/types';
import type { PluginCompletionItem } from '@/modules/plugins';

const testState = vi.hoisted(() => ({
  plugins: [] as Plugin[],
  fetch: vi.fn(),
}));

vi.mock('@/modules/plugins', () => ({
  useOptionalPlugins: () => testState.plugins,
  matchPluginInputCompletion: (plugins: Plugin[], text: string) => {
    if (plugins.length === 0) return null;
    const match = /(?:^|\s)(#)([^\s]*)$/.exec(text);
    if (!match) return null;
    return { trigger: '#', query: match[2], tokenStart: match.index + match[0].lastIndexOf('#'), plugins };
  },
  fetchPluginCompletions: (...args: unknown[]) => testState.fetch(...args),
}));

const { usePluginInputCompletions } = await import('@/modules/chat/hooks/usePluginInputCompletions');

const plugin: Plugin = {
  name: 'keyboard', displayName: 'Keyboard', version: '1.0.0', description: '', author: '', icon: 'Puzzle',
  type: 'module', slot: 'tab', entry: 'dist/index.js', server: null, permissions: [],
  inputCompletions: [{ trigger: '#', position: 'anywhere' }], enabled: true, serverRunning: false,
  dirName: 'keyboard', repoUrl: null,
};

const items: PluginCompletionItem[] = [
  { id: 'a', label: 'Alpha', insertText: '#alpha ' },
  { id: 'b', label: 'Beta', insertText: '#beta ' },
];

const key = (value: string, isComposing = false) => ({
  key: value,
  preventDefault: vi.fn(),
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  nativeEvent: { isComposing },
}) as unknown as KeyboardEvent<HTMLTextAreaElement>;

function useCompletionHarness(initialInput: string) {
  const [input, setInput] = useState(initialInput);
  const [cursorPosition, setCursorPosition] = useState(initialInput.indexOf(' suffix') >= 0
    ? initialInput.indexOf(' suffix')
    : initialInput.length);
  const completion = usePluginInputCompletions({
    input, cursorPosition, setCursorPosition, setInput,
    textareaRef: { current: null }, selectedProject: null, sessionId: null, provider: 'codex',
    isCommandMenuOpen: false, isFileDropdownOpen: false,
  });
  return {
    input,
    replaceInput(value: string) {
      setInput(value);
      setCursorPosition(value.length);
    },
    ...completion,
  };
}

beforeEach(() => {
  testState.plugins = [plugin];
  testState.fetch.mockReset();
  testState.fetch.mockResolvedValue(items);
});

describe('usePluginInputCompletions', () => {
  it('navigates and inserts with Tab without disturbing text after the cursor', async () => {
    const view = renderHook(() => useCompletionHarness('prefix #x suffix'));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('ArrowDown')); });
    assert.equal(view.result.current.selectedPluginCompletionIndex, 1);
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('ArrowUp')); });
    assert.equal(view.result.current.selectedPluginCompletionIndex, 0);
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('Tab')); });
    assert.equal(view.result.current.input, 'prefix #alpha  suffix');
  });

  it('handles Enter and Escape, and leaves IME candidate keys untouched', async () => {
    const view = renderHook(() => useCompletionHarness('#x'));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    const composingArrow = key('ArrowDown', true);
    assert.equal(view.result.current.handlePluginCompletionKeyDown(composingArrow), false);
    assert.equal(vi.mocked(composingArrow.preventDefault).mock.calls.length, 0);
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('Enter')); });
    assert.equal(view.result.current.input, '#alpha ');

    act(() => { view.result.current.replaceInput('#x'); });
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('Escape')); });
    assert.equal(view.result.current.showPluginCompletions, false);
  });

  it('keeps a non-whitespace completion closed until the inserted token changes', async () => {
    testState.fetch.mockResolvedValue([{ id: 'a', label: 'Alpha', insertText: '#alpha' }]);
    const view = renderHook(() => useCompletionHarness('#x'));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('Enter')); });
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, false));
    assert.equal(view.result.current.input, '#alpha');

    act(() => { view.result.current.replaceInput('#alphax'); });
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
  });

  it('clears stale items while the next token request is pending and degrades with no plugins', async () => {
    let resolveNext!: (value: PluginCompletionItem[]) => void;
    testState.fetch.mockImplementation(({ context }: { context: { query: string } }) => (
      context.query.endsWith(':')
        ? new Promise<PluginCompletionItem[]>((resolve) => { resolveNext = resolve; })
        : Promise.resolve(items)
    ));
    const view = renderHook(() => useCompletionHarness('#x'));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    act(() => { view.result.current.replaceInput('#x:'); });
    await waitFor(() => assert.equal(view.result.current.pluginCompletionItems.length, 0));
    assert.equal(view.result.current.showPluginCompletions, false);
    act(() => { resolveNext(items); });
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));

    testState.plugins = [];
    act(() => { view.result.current.replaceInput('#none'); });
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, false));
  });
});
