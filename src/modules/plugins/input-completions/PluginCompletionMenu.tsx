import { Fragment, useEffect, useId, useRef } from 'react';

import { LLMProviderLogo } from '@/shared/ui';
import type { PluginCompletionItem } from '@/modules/plugins/tool-renderers/loadToolRendererModule';

type PluginCompletionMenuProps = {
  items: PluginCompletionItem[];
  selectedIndex: number;
  onSelect: (item: PluginCompletionItem) => void;
  isOpen: boolean;
  listboxId?: string;
  getOptionId?: (index: number) => string;
};

/** Rendered by chat's ChatComposer above the textarea for plugin-provided input completions. */
export function PluginCompletionMenu({
  items,
  selectedIndex,
  onSelect,
  isOpen,
  listboxId,
  getOptionId,
}: PluginCompletionMenuProps) {
  const fallbackListboxId = useId();
  const resolvedListboxId = listboxId ?? fallbackListboxId;
  const resolveOptionId = getOptionId ?? ((index: number) => `${resolvedListboxId}-option-${index}`);
  const selectedRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex]);

  if (!isOpen || items.length === 0) return null;
  return (
    <div
      id={resolvedListboxId}
      role="listbox"
      aria-label="Plugin completions"
      data-escape-layer
      className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-64 overflow-y-auto rounded-xl border border-border/50 bg-card/95 py-1 shadow-lg backdrop-blur-md"
    >
      {items.map((item, index) => {
        const showGroup = Boolean(item.group && item.group !== items[index - 1]?.group);
        const isSelected = index === selectedIndex;
        return (
          <Fragment key={`${item.id}:${index}`}>
            {showGroup && (
              <div role="presentation" className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {item.group}
              </div>
            )}
            <button
              id={resolveOptionId(index)}
              ref={isSelected ? selectedRef : undefined}
              type="button"
              role="option"
              aria-selected={isSelected}
              tabIndex={-1}
              className={`flex w-full touch-manipulation items-center gap-3 px-3 py-2 text-left ${isSelected ? 'bg-primary/8 text-primary' : 'text-foreground hover:bg-accent/50'}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item)}
            >
              {item.providerIcon && <LLMProviderLogo provider={item.providerIcon} className="h-5 w-5 shrink-0" />}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{item.label}</span>
                  {item.detail && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{item.detail}</span>}
                </span>
                {item.description && <span className="block truncate text-xs text-muted-foreground">{item.description}</span>}
              </span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}
