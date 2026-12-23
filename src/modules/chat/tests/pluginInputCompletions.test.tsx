import assert from 'node:assert/strict';

import { useCallback, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { Plugin, Project } from '@/shared/types';
import type { PluginCompletionItem } from '@/modules/plugins';

const testState = vi.hoisted(() => ({
  plugins: [] as Plugin[],
  fetch: vi.fn(),
  getFiles: vi.fn(),
}));

const mockMatchPluginInputCompletion = (plugins: Plugin[], text: string) => {
  if (plugins.length === 0) return null;
  const match = /(?:^|\s)(#)([^\s]*)$/.exec(text);
  if (!match) return null;
  const tokenStart = match.index + match[0].length - match[1].length - match[2].length;
  return { trigger: '#', query: match[2], tokenStart, plugins };
};

vi.mock('@/modules/plugins', () => ({
  useOptionalPlugins: () => testState.plugins,
  matchPluginInputCompletion: mockMatchPluginInputCompletion,
  fetchPluginCompletions: (...args: unknown[]) => testState.fetch(...args),
}));

vi.mock('@/shared/api', () => ({
  api: {
    getFiles: (...args: unknown[]) => testState.getFiles(...args),
  },
}));

const { usePluginInputCompletions } = await import('@/modules/chat/hooks/usePluginInputCompletions');
const { useFileMentions } = await import('@/modules/chat/hooks/useFileMentions');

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

function useCompletionHarness(
  initialInput: string,
  options: { debounceMs?: number; textareaRef?: RefObject<HTMLTextAreaElement> } = {},
) {
  const [input, setInput] = useState(initialInput);
  const [cursorPosition, setCursorPosition] = useState(initialInput.indexOf(' suffix') >= 0
    ? initialInput.indexOf(' suffix')
    : initialInput.length);
  const completion = usePluginInputCompletions({
    input,
    cursorPosition,
    setCursorPosition,
    setInput,
    textareaRef: options.textareaRef ?? { current: null },
    selectedProject: null,
    sessionId: null,
    provider: 'codex',
    isCommandMenuOpen: false,
    debounceMs: options.debounceMs ?? 0,
  });
  return {
    input,
    cursorPosition,
    setCursorPosition,
    replaceInput(value: string, nextCursor = value.length) {
      setInput(value);
      setCursorPosition(nextCursor);
    },
    ...completion,
  };
}

beforeEach(() => {
  testState.plugins = [plugin];
  testState.fetch.mockReset();
  testState.fetch.mockResolvedValue(items);
  testState.getFiles.mockReset();
  testState.getFiles.mockResolvedValue({
    ok: true,
    json: async () => [{ type: 'file', name: 'host.ts', path: '/repo/host.ts' }],
  });
});

afterEach(() => {
  vi.useRealTimers();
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

  it('replaces the complete token when the trigger character repeats inside the query', async () => {
    const view = renderHook(() => useCompletionHarness('#a#b'));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));
    act(() => { view.result.current.handlePluginCompletionKeyDown(key('Enter')); });
    assert.equal(view.result.current.input, '#alpha ');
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

  it('debounces rapid edits and cancels pending timers on unmount', async () => {
    vi.useFakeTimers();
    const view = renderHook(
      ({ input }: { input: string }) => usePluginInputCompletions({
        input,
        cursorPosition: input.length,
        setCursorPosition: () => {},
        setInput: () => {},
        textareaRef: { current: null },
        selectedProject: null,
        sessionId: null,
        provider: 'codex',
        isCommandMenuOpen: false,
      }),
      { initialProps: { input: '#a' } },
    );

    act(() => { vi.advanceTimersByTime(50); });
    view.rerender({ input: '#ab' });
    act(() => { vi.advanceTimersByTime(50); });
    view.rerender({ input: '#abc' });
    assert.equal(testState.fetch.mock.calls.length, 0);

    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    });
    assert.equal(testState.fetch.mock.calls.length, 1);
    assert.equal((testState.fetch.mock.calls[0][0] as { context: { query: string } }).context.query, 'abc');

    view.rerender({ input: '#abcd' });
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    assert.equal(testState.fetch.mock.calls.length, 1);
  });

  it('preserves text after the caret when keyboard navigation moves selectionStart left', async () => {
    const textarea = document.createElement('textarea');
    textarea.value = '#ab';
    textarea.setSelectionRange(3, 3);
    const textareaRef: RefObject<HTMLTextAreaElement> = { current: textarea };

    const view = renderHook(() => useCompletionHarness('#ab', { textareaRef }));
    await waitFor(() => assert.equal(view.result.current.showPluginCompletions, true));

    // Simulate ArrowLeft moving the caret before `b` without changing the input text.
    textarea.setSelectionRange(2, 2);
    act(() => {
      view.result.current.handlePluginCompletionKeyDown(key('Enter'));
    });
    assert.equal(view.result.current.input, '#alpha b');
  });

  it('lets plugin-owned tokens containing @ take precedence over file mentions while keeping standalone @host working', async () => {
    const project: Project = { projectId: 'p1', displayName: 'Repo', fullPath: '/repo' };
    const view = renderHook(() => {
      const [input, setInput] = useState('#user@host');
      const textareaRef = useRef<HTMLTextAreaElement>(null);
      const isTokenOwnedElsewhere = useCallback(
        (textBeforeCursor: string) => mockMatchPluginInputCompletion(testState.plugins, textBeforeCursor) !== null,
        [],
      );
      const mentions = useFileMentions({
        selectedProject: project,
        input,
        setInput,
        textareaRef,
        isTokenOwnedElsewhere,
      });
      const completions = usePluginInputCompletions({
        input,
        cursorPosition: mentions.cursorPosition,
        setCursorPosition: mentions.setCursorPosition,
        setInput,
        textareaRef,
        selectedProject: project,
        sessionId: null,
        provider: 'codex',
        isCommandMenuOpen: false,
        debounceMs: 0,
      });
      return {
        input,
        type(next: string) {
          setInput(next);
          mentions.setCursorPosition(next.length);
        },
        mentions,
        completions,
      };
    });

    act(() => { view.result.current.type('#user@host'); });
    await waitFor(() => assert.equal(view.result.current.completions.showPluginCompletions, true));
    assert.equal(view.result.current.mentions.showFileDropdown, false);
    assert.equal(
      (testState.fetch.mock.calls.at(-1)?.[0] as { context?: { query?: string } } | undefined)?.context?.query,
      'user@host',
    );

    act(() => { view.result.current.type('@host'); });
    await waitFor(() => assert.equal(view.result.current.mentions.showFileDropdown, true));
    assert.equal(view.result.current.completions.showPluginCompletions, false);
  });
});
