import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsRowProps = {
  label: string;
  description?: string;
  children: ReactNode;
  className?: string;
  /**
   * Label above a full-width control on a phone. For a text field, list or
   * slider: side by side on a narrow screen the control took the width and
   * squeezed the description to a word per line.
   */
  stacked?: boolean;
};

/** Used by the settings module's appearance, browser-use and tasks tabs to lay out one labelled setting and its control. */
export default function SettingsRow({ label, description, children, className, stacked = false }: SettingsRowProps) {
  return (
    <div className={cn(
      stacked
        ? 'flex flex-col items-stretch gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4'
        : 'flex items-center justify-between gap-4 px-4 py-4',
      className,
    )}>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description && (
          <div className="mt-0.5 text-sm text-muted-foreground">{description}</div>
        )}
      </div>
      <div className={stacked ? 'w-full sm:w-auto sm:flex-shrink-0' : 'flex-shrink-0'}>{children}</div>
    </div>
  );
}
