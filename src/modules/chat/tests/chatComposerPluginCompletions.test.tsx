import assert from 'node:assert/strict';

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import '@/modules/i18n';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { useEscapeToAbortSession } from '@/modules/chat/hooks/useEscapeToAbortSession';
import type { PluginCompletionItem } from '@/modules/plugins';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';

type ComposerProps = ComponentProps<typeof ChatComposer>;

const items: PluginCompletionItem[] = [
  { id: 'a', label: 'Alpha', insertText: '#alpha ' },
  { id: 'b', label: 'Beta', insertText: '#beta ' },
];

const createComposerProps = (overrides: Partial<ComposerProps>): ComposerProps => ({
  pendingPermissionRequests: [],
  handlePermissionDecision: () => undefined,
  handleGrantToolPermission: () => ({ success: true }),
  activity: null,
  isLoading: false,
  onAbortSession: () => undefined,
  permissionMode: 'default',
  availablePermissionModes: ['default'],
  onSelectPermissionMode: () => undefined,
  providerLabel: 'Claude',
  effort: 'medium',
  availableEffortOptions: [],
  onSelectEffort: () => undefined,
  model: 'test-model',
  availableModelOptions: [],
  onSelectModel: () => undefined,
  modelsLoading: false,
  tokenBudget: null,
  onShowTokenUsage: () => undefined,
  slashCommandsCount: 0,
  onToggleCommandMenu: () => undefined,
  hasInput: true,
  onClearInput: () => undefined,
  onSubmit: () => undefined,
  isDragActive: false,
  queuedDraft: null,
  backgroundSendPrompt: null,
  onResolveBackgroundSendPrompt: () => undefined,
  isEditingSentMessage: false,
  onCancelEditMessage: () => undefined,
  scheduledMessages: [],
  onScheduleMessage: () => undefined,
  onCancelScheduledMessage: () => undefined,
  onEditQueuedDraft: () => undefined,
  onDeleteQueuedDraft: () => undefined,
  attachedFiles: [],
  onRemoveAttachment: () => undefined,
  attachmentRejections: [],
  onDismissAttachmentRejections: () => undefined,
  showFileDropdown: false,
  filteredFiles: [],
  selectedFileIndex: -1,
  onSelectFile: () => undefined,
  filteredCommands: [],
  selectedCommandIndex: -1,
  onCommandSelect: () => undefined,
  onCloseCommandMenu: () => undefined,
  isCommandMenuOpen: false,
  frequentCommands: [],
  getRootProps: () => ({}),
  getInputProps: () => ({}),
  openAttachmentPicker: () => undefined,
  inputHighlightRef: createRef<HTMLDivElement>() as ComposerProps['inputHighlightRef'],
  renderInputWithMentions: (text) => text,
  textareaRef: createRef<HTMLTextAreaElement>() as ComposerProps['textareaRef'],
  input: '#ab',
  onInputChange: () => undefined,
  onTextareaClick: () => undefined,
  onTextareaSelect: () => undefined,
  onTextareaKeyDown: () => undefined,
  onTextareaPaste: () => undefined,
  onTextareaScrollSync: () => undefined,
  onTextareaInput: () => undefined,
  placeholder: 'Message',
  isTextareaExpanded: false,
  ...overrides,
});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChatComposer plugin completion accessibility, cursor sync, and Escape isolation', () => {
  it('syncs cursor selection events, wires ARIA listbox attributes, and shields Escape from aborting a running session', () => {
    let syncedCursor = -1;
    const onTextareaSelect = vi.fn((event: { currentTarget: HTMLTextAreaElement }) => {
      syncedCursor = event.currentTarget.selectionStart;
    });
    const onAbortSession = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>() as ComposerProps['textareaRef'];

    function Harness({ selectedIndex, isOpen }: { selectedIndex: number; isOpen: boolean }) {
      useEscapeToAbortSession({
        canAbortSession: true,
        onAbortSession,
        composerRef: textareaRef,
      });
      return (
        <UiPreferencesProvider>
          <ChatComposer
            {...createComposerProps({
              textareaRef,
              input: '#ab',
              onTextareaSelect,
              pluginCompletionItems: items,
              selectedPluginCompletionIndex: selectedIndex,
              showPluginCompletions: isOpen,
            })}
          />
        </UiPreferencesProvider>
      );
    }

    const view = render(<Harness selectedIndex={1} isOpen />);
    const textarea = screen.getByPlaceholderText('Message') as HTMLTextAreaElement;
    const listbox = screen.getByRole('listbox');
    const options = screen.getAllByRole('option');

    assert.equal(textarea.getAttribute('aria-expanded'), 'true');
    assert.equal(textarea.getAttribute('aria-controls'), listbox.id);
    assert.equal(textarea.getAttribute('aria-activedescendant'), options[1].id);
    assert.equal(options[1].getAttribute('aria-selected'), 'true');
    assert.equal(listbox.hasAttribute('data-escape-layer'), true);

    textarea.setSelectionRange(2, 2);
    fireEvent.keyUp(textarea, { key: 'ArrowLeft' });
    assert.equal(syncedCursor, 2);
    assert.equal(onTextareaSelect.mock.calls.length > 0, true);

    // While the completion popup is open, Escape must not abort the running session.
    fireEvent.keyDown(textarea, { key: 'Escape' });
    assert.equal(onAbortSession.mock.calls.length, 0);

    // Once closed, ARIA popup references clear and Escape can abort again.
    view.rerender(<Harness selectedIndex={0} isOpen={false} />);
    assert.equal(textarea.getAttribute('aria-expanded'), 'false');
    assert.equal(textarea.getAttribute('aria-controls'), null);
    assert.equal(textarea.getAttribute('aria-activedescendant'), null);
    fireEvent.keyDown(textarea, { key: 'Escape' });
    assert.equal(onAbortSession.mock.calls.length, 1);
  });
});
