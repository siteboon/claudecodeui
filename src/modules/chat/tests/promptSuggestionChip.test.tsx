import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import PromptSuggestionChip from '@/modules/chat/composer/PromptSuggestionChip';

describe('PromptSuggestionChip', () => {
  afterEach(cleanup);

  it('shows the suggestion and hands it over or dismisses it', () => {
    const onUse = vi.fn();
    const onDismiss = vi.fn();
    render(<PromptSuggestionChip suggestion="Run the tests" onUse={onUse} onDismiss={onDismiss} />);

    expect(screen.getByText('Run the tests')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Use suggested prompt/ }));
    expect(onUse).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss suggestion' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onUse).toHaveBeenCalledTimes(1);
  });
});
