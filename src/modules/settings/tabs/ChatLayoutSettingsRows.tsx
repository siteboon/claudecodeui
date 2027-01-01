import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsRow from '@/modules/settings/SettingsRow';
import {
  CHAT_LINE_HEIGHT_RANGE,
  CHAT_SIDE_PADDING_RANGE,
  readChatLineHeight,
  readChatSidePadding,
  writeChatLineHeight,
  writeChatSidePadding,
} from '@/shared/chatLayout';
import { subscribeToUserPreferences } from '@/shared/userSettings';

type LayoutSliderProps = {
  label: string;
  value: number | null;
  range: { min: number; max: number; stock: number; step?: number };
  /** How the value reads beside the slider; whole pixels by default. */
  format?: (value: number) => string;
  onChange: (value: number | null) => void;
  resetLabel: string;
  stockLabel: string;
};

const formatPixels = (value: number) => `${value} px`;

/** A slider with its value beside it (whole pixels unless told otherwise); Reset returns to the stock layout. */
function LayoutSlider({ label, value, range, format = formatPixels, onChange, resetLabel, stockLabel }: LayoutSliderProps) {
  const shown = value ?? range.stock;
  const text = format(shown);
  return (
    <div className="flex w-full items-center gap-3 sm:w-72">
      <input
        type="range"
        min={range.min}
        max={range.max}
        step={range.step ?? 1}
        value={shown}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        aria-valuetext={text}
        className="h-2 min-w-0 flex-1 cursor-pointer touch-manipulation accent-primary"
      />
      <span className="w-12 shrink-0 text-right text-sm tabular-nums text-foreground">{text}</span>
      <button
        type="button"
        onClick={() => onChange(null)}
        disabled={value === null}
        title={value === null ? stockLabel : resetLabel}
        className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
      >
        {resetLabel}
      </button>
    </div>
  );
}

/**
 * Rendered by AppearanceSettingsTab next to the message font: the line
 * spacing of chat text and the side padding of the transcript on phones. The stock
 * layout stays as it is until a value is chosen (shared/chatLayout).
 */
export default function ChatLayoutSettingsRows() {
  const { t, i18n } = useTranslation('settings');
  const sidePadding = useSyncExternalStore(subscribeToUserPreferences, readChatSidePadding);
  const lineHeight = useSyncExternalStore(subscribeToUserPreferences, readChatLineHeight);
  const lineHeightLabel = t('appearanceSettings.chatLineHeight.label', { defaultValue: 'Line spacing' });
  // 1.4 reads "1,40" in Russian: the reader's own decimal separator.
  const formatLineHeight = (value: number) => value.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const paddingLabel = t('appearanceSettings.chatSidePadding.label', { defaultValue: 'Side padding on phones' });
  const resetLabel = t('appearanceSettings.chatLayoutReset', { defaultValue: 'Reset' });
  const stockLabel = t('appearanceSettings.chatLayoutStock', { defaultValue: 'Standard value' });

  return (
    <>
      <SettingsRow
        stacked
        label={lineHeightLabel}
        description={t('appearanceSettings.chatLineHeight.description', {
          defaultValue: 'Space between lines of chat text, as a multiple of the text size. Standard: {{value}}.',
          value: formatLineHeight(CHAT_LINE_HEIGHT_RANGE.stock),
        })}
      >
        <LayoutSlider
          label={lineHeightLabel}
          value={lineHeight}
          range={CHAT_LINE_HEIGHT_RANGE}
          format={formatLineHeight}
          onChange={writeChatLineHeight}
          resetLabel={resetLabel}
          stockLabel={stockLabel}
        />
      </SettingsRow>
      <SettingsRow
        stacked
        label={paddingLabel}
        description={t('appearanceSettings.chatSidePadding.description', {
          defaultValue: 'Space between the screen edge and the messages and the input on a phone. Standard: {{value}} px.',
          value: CHAT_SIDE_PADDING_RANGE.stock,
        })}
      >
        <LayoutSlider
          label={paddingLabel}
          value={sidePadding}
          range={CHAT_SIDE_PADDING_RANGE}
          onChange={writeChatSidePadding}
          resetLabel={resetLabel}
          stockLabel={stockLabel}
        />
      </SettingsRow>
    </>
  );
}
