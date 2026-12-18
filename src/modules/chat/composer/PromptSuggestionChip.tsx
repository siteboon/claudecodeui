import { CornerDownRight, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type PromptSuggestionChipProps = {
  suggestion: string;
  onUse: () => void;
  onDismiss: () => void;
};

/**
 * Rendered by chat's ChatComposer above an empty input: Claude's predicted
 * next prompt, like the greyed-out suggestion in the Claude Code terminal.
 * Tapping it (or → in the empty input) puts it in the input for review;
 * nothing is sent until the user sends it.
 */
export default function PromptSuggestionChip({ suggestion, onUse, onDismiss }: PromptSuggestionChipProps) {
  const { t } = useTranslation('chat');
  const useLabel = t('input.promptSuggestion.use', { defaultValue: 'Use suggested prompt (→)' });
  const dismissLabel = t('input.promptSuggestion.dismiss', { defaultValue: 'Dismiss suggestion' });

  return (
    <div className="chat-content-width mx-auto mb-1.5 flex items-center gap-1 rounded-xl border border-dashed border-border bg-card/80 text-sm text-muted-foreground">
      <button
        type="button"
        onClick={onUse}
        title={useLabel}
        aria-label={`${useLabel}: ${suggestion}`}
        className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left transition-colors hover:text-foreground"
      >
        <CornerDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="line-clamp-2 break-words">{suggestion}</span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        title={dismissLabel}
        aria-label={dismissLabel}
        className="shrink-0 rounded-lg p-2 transition-colors hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>
    </div>
  );
}
