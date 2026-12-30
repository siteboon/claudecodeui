import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { SESSION_TAB_LIMIT_DEFAULT, SESSION_TAB_LIMIT_MAX, SESSION_TAB_LIMIT_MIN } from '@/shared/constants';

/**
 * Appearance settings let the user choose how many sessions the workspace
 * header keeps open as tabs. The choice is kept with the browser, so it is
 * still there on the next visit.
 */

const limitField = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Open session tabs' });

/** Renders the row as a newly loaded page would: the limit is read from storage again. */
const renderRowOnNewPage = async () => {
  vi.resetModules();
  const { default: SessionTabLimitSettingsRow } = await import('@/modules/settings/tabs/SessionTabLimitSettingsRow');
  return render(<SessionTabLimitSettingsRow />);
};

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.resetModules(); });

describe('the open session tabs setting', () => {
  it('starts on the default and offers every limit from the smallest to the largest', async () => {
    await renderRowOnNewPage();

    expect(limitField().value).toBe(String(SESSION_TAB_LIMIT_DEFAULT));
    const choices = Array.from(limitField().options, (option) => Number(option.value));
    expect(choices[0]).toBe(SESSION_TAB_LIMIT_MIN);
    expect(choices[choices.length - 1]).toBe(SESSION_TAB_LIMIT_MAX);
    expect(choices).toHaveLength(SESSION_TAB_LIMIT_MAX - SESSION_TAB_LIMIT_MIN + 1);
  });

  it('keeps the chosen limit for the next visit', async () => {
    const { unmount } = await renderRowOnNewPage();
    fireEvent.change(limitField(), { target: { value: '3' } });
    expect(limitField().value).toBe('3');
    unmount();

    await renderRowOnNewPage();

    expect(limitField().value).toBe('3');
  });

  it('falls back to the default when the stored limit is not a number', async () => {
    localStorage.setItem('workspace-session-tab-limit', 'many');

    await renderRowOnNewPage();

    expect(limitField().value).toBe(String(SESSION_TAB_LIMIT_DEFAULT));
  });
});
