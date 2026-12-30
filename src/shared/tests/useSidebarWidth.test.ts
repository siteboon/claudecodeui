import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampSidebarWidth,
  parseSidebarWidth,
  useSidebarWidth,
} from '@/shared/hooks/useSidebarWidth';

test('the sidebar width is clamped to the supported range', () => {
  assert.equal(clampSidebarWidth(SIDEBAR_WIDTH_MIN - 100), SIDEBAR_WIDTH_MIN);
  assert.equal(clampSidebarWidth(SIDEBAR_WIDTH_MAX + 100), SIDEBAR_WIDTH_MAX);
  assert.equal(clampSidebarWidth(320), 320);
  assert.equal(clampSidebarWidth(320.6), 321);
});

test('a stored width is restored, and a broken one falls back to the default', () => {
  assert.equal(parseSidebarWidth('420'), 420);
  assert.equal(parseSidebarWidth('9999'), SIDEBAR_WIDTH_MAX);
  assert.equal(parseSidebarWidth('10'), SIDEBAR_WIDTH_MIN);
  assert.equal(parseSidebarWidth(null), SIDEBAR_WIDTH_DEFAULT);
  assert.equal(parseSidebarWidth('wide, please'), SIDEBAR_WIDTH_DEFAULT);
  assert.equal(parseSidebarWidth(undefined), SIDEBAR_WIDTH_DEFAULT);
  // A numeric prefix is not a width: '320px' is as broken as 'wide, please'.
  assert.equal(parseSidebarWidth('320px'), SIDEBAR_WIDTH_DEFAULT);
  assert.equal(parseSidebarWidth(''), SIDEBAR_WIDTH_DEFAULT);
});

test('the default width matches the previous fixed sidebar', () => {
  assert.equal(SIDEBAR_WIDTH_DEFAULT, 288); // md:w-72
});


test('restores a saved width and persists only when requested', () => {
  window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '400');
  const { result, unmount } = renderHook(() => useSidebarWidth());
  try {
    assert.equal(result.current.width, 400);
    act(() => result.current.setWidth(450, false));
    assert.equal(result.current.width, 450);
    assert.equal(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY), '400');
    act(() => result.current.setWidth(450));
    assert.equal(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY), '450');
    act(() => result.current.resetWidth());
    assert.equal(result.current.width, SIDEBAR_WIDTH_DEFAULT);
    assert.equal(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY), String(SIDEBAR_WIDTH_DEFAULT));
  } finally {
    unmount();
    window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
  }
});
