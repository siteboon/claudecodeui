import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The workspace keeps a saved Browser panel open through a reload. For that it
 * has to tell "Browser Use is off" from "the server has not answered yet", so
 * the hook reports nothing until the first answer.
 */

let answer: () => Promise<unknown> = async () => ({ ok: true, json: async () => ({ data: { settings: { enabled: true } } }) });
const settings = vi.fn(() => answer());

vi.mock('@/shared/api', () => ({ api: { browserUse: { settings } } }));

const { useBrowserUseEnabled } = await import('@/modules/browser-use/hooks/useBrowserUseEnabled');

beforeEach(() => {
  settings.mockClear();
});

describe('whether Browser Use is enabled', () => {
  it('is not known until the server answers, then on', async () => {
    answer = async () => ({ ok: true, json: async () => ({ data: { settings: { enabled: true } } }) });

    const { result } = renderHook(() => useBrowserUseEnabled());

    expect(result.current.browserUseEnabled).toBeNull();
    await waitFor(() => expect(result.current.browserUseEnabled).toBe(true));
  });

  it('is off when the server says so, and when the server cannot be asked', async () => {
    answer = async () => ({ ok: true, json: async () => ({ data: { settings: { enabled: false } } }) });
    const off = renderHook(() => useBrowserUseEnabled());
    await waitFor(() => expect(off.result.current.browserUseEnabled).toBe(false));

    answer = async () => { throw new Error('offline'); };
    const failed = renderHook(() => useBrowserUseEnabled());
    await waitFor(() => expect(failed.result.current.browserUseEnabled).toBe(false));
  });

  it('asks again when the settings are changed', async () => {
    answer = async () => ({ ok: true, json: async () => ({ data: { settings: { enabled: false } } }) });
    const { result } = renderHook(() => useBrowserUseEnabled());
    await waitFor(() => expect(result.current.browserUseEnabled).toBe(false));

    answer = async () => ({ ok: true, json: async () => ({ data: { settings: { enabled: true } } }) });
    window.dispatchEvent(new Event('browserUseSettingsChanged'));

    await waitFor(() => expect(result.current.browserUseEnabled).toBe(true));
    expect(settings).toHaveBeenCalledTimes(2);
  });
});
