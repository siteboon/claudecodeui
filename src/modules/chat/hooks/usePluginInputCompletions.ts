import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent, RefObject, SetStateAction } from 'react';

import {
  fetchPluginCompletions,
  matchPluginInputCompletion,
  useOptionalPlugins,
} from '@/modules/plugins';
import type { PluginCompletionItem } from '@/modules/plugins';
import type { LLMProvider, Project, ProviderModelsDefinition } from '@/shared/types';

type UsePluginInputCompletionsArgs = {
  input: string;
  cursorPosition: number;
  setCursorPosition: (position: number) => void;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
  selectedProject: Project | null;
  sessionId: string | null;
  provider: LLMProvider | null;
  providerModelCatalog?: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  isCommandMenuOpen: boolean;
  debounceMs?: number;
};

const EMPTY_PROVIDER_MODEL_CATALOG: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};
const COMPLETION_DEBOUNCE_MS = 120;

/** Owns plugin completion matching, async loading, selection and keyboard insertion for the chat composer. */
export function usePluginInputCompletions({
  input,
  cursorPosition,
  setCursorPosition,
  setInput,
  textareaRef,
  selectedProject,
  sessionId,
  provider,
  providerModelCatalog = EMPTY_PROVIDER_MODEL_CATALOG,
  isCommandMenuOpen,
  debounceMs = COMPLETION_DEBOUNCE_MS,
}: UsePluginInputCompletionsArgs) {
  const plugins = useOptionalPlugins();
  // Results are retained for keyboard and pointer selection until the active token changes.
  const [pluginCompletionItems, setPluginCompletionItems] = useState<PluginCompletionItem[]>([]);
  // The highlighted result wraps at both ends under ArrowUp/ArrowDown.
  const [selectedPluginCompletionIndex, setSelectedPluginCompletionIndex] = useState(0);
  // Escape and failed/empty loads close the popup without mutating the user's input.
  const [showPluginCompletions, setShowPluginCompletions] = useState(false);
  const requestIdRef = useRef(0);
  const matchRef = useRef<ReturnType<typeof matchPluginInputCompletion>>(null);
  const suppressedTokenRef = useRef<string | null>(null);

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    // The slash-command menu can be opened manually regardless of the active token, so it takes priority.
    // File mentions defer to plugin-owned tokens (e.g. `#user@host`) inside useFileMentions, and `@` is
    // reserved so standalone `@host` mentions never match a plugin trigger.
    if (isCommandMenuOpen) {
      matchRef.current = null;
      setShowPluginCompletions(false);
      setPluginCompletionItems([]);
      return;
    }

    const textBeforeCursor = input.slice(0, cursorPosition);
    const match = matchPluginInputCompletion(plugins, textBeforeCursor);
    matchRef.current = match;
    if (!match) {
      suppressedTokenRef.current = null;
      setShowPluginCompletions(false);
      setPluginCompletionItems([]);
      return;
    }

    const tokenKey = `${match.tokenStart}:${textBeforeCursor.slice(match.tokenStart)}`;
    if (suppressedTokenRef.current === tokenKey) {
      setShowPluginCompletions(false);
      setPluginCompletionItems([]);
      return;
    }
    suppressedTokenRef.current = null;
    // Never leave results for the previous token selectable while this request is pending or in flight.
    setShowPluginCompletions(false);
    setPluginCompletionItems([]);

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || requestIdRef.current !== requestId) return;
      void fetchPluginCompletions({
        plugins: match.plugins,
        context: {
          trigger: match.trigger,
          query: match.query,
          textBeforeCursor,
          project: selectedProject
            ? { name: selectedProject.displayName || selectedProject.projectId, path: selectedProject.fullPath || selectedProject.path || '' }
            : null,
          sessionId,
          provider,
        },
        providerModelCatalog,
      }).then((items) => {
        if (cancelled || requestIdRef.current !== requestId) return;
        setPluginCompletionItems(items);
        setSelectedPluginCompletionIndex(0);
        setShowPluginCompletions(items.length > 0);
      });
    }, debounceMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [cursorPosition, debounceMs, input, isCommandMenuOpen, plugins, provider, providerModelCatalog, selectedProject, sessionId]);

  const selectPluginCompletion = useCallback((item: PluginCompletionItem) => {
    const textarea = textareaRef.current;
    const hasLiveSelection = textarea !== null
      && textarea.value === input
      && typeof textarea.selectionStart === 'number';
    const effectiveCursor = hasLiveSelection ? textarea.selectionStart : cursorPosition;
    const match = hasLiveSelection && effectiveCursor !== cursorPosition
      ? matchPluginInputCompletion(plugins, input.slice(0, effectiveCursor))
      : matchRef.current;
    if (!match) return;
    const nextInput = `${input.slice(0, match.tokenStart)}${item.insertText}${input.slice(effectiveCursor)}`;
    const nextCursor = match.tokenStart + item.insertText.length;
    suppressedTokenRef.current = item.keepOpen ? null : `${match.tokenStart}:${item.insertText}`;
    setInput(nextInput);
    setCursorPosition(nextCursor);
    if (!item.keepOpen) setShowPluginCompletions(false);
    requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
      textareaRef.current?.focus();
    });
  }, [cursorPosition, input, plugins, setCursorPosition, setInput, textareaRef]);

  const handlePluginCompletionKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent?.isComposing) return false;
    if (!showPluginCompletions) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      requestIdRef.current += 1;
      setShowPluginCompletions(false);
      return true;
    }
    if (pluginCompletionItems.length === 0) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      setSelectedPluginCompletionIndex(index => (index + direction + pluginCompletionItems.length) % pluginCompletionItems.length);
      return true;
    }
    const plainEnter = event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (event.key === 'Tab' || plainEnter) {
      event.preventDefault();
      selectPluginCompletion(pluginCompletionItems[selectedPluginCompletionIndex] ?? pluginCompletionItems[0]);
      return true;
    }
    return false;
  }, [pluginCompletionItems, selectedPluginCompletionIndex, selectPluginCompletion, showPluginCompletions]);

  return {
    pluginCompletionItems,
    selectedPluginCompletionIndex,
    showPluginCompletions,
    selectPluginCompletion,
    handlePluginCompletionKeyDown,
  };
}
