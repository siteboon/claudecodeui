import assert from 'node:assert/strict';

import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { downloadTranscriptExport } from '@/modules/chat/utils/chatExport';
import type { ChatMessage } from '@/shared/types';

/**
 * Issue #1197: a download started from a blob URL can be cancelled in Firefox
 * and Safari when the URL is released in the same task as the click, because
 * they read it after click() returns. The transcript export released it at
 * once; the file tree's download had already been fixed.
 */
describe('transcript export download', () => {
  const OBJECT_URL = 'blob:transcript-export';
  const events: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    events.length = 0;
    URL.createObjectURL = vi.fn(() => OBJECT_URL);
    URL.revokeObjectURL = vi.fn(() => { events.push('released'); });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      events.push(`clicked ${this.download}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps the file link alive until after the click has been handled', async () => {
    vi.setSystemTime(new Date('2026-09-19T10:00:00.000Z'));
    const messages = [{ type: 'user', content: 'hello', timestamp: new Date() }] as ChatMessage[];

    await downloadTranscriptExport('json', {
      messages,
      sessionTitle: 'My chat',
      provider: 'claude',
      createDiff: () => [],
    });

    assert.equal(events.length, 1, `the link must still be alive when the click returns; got ${JSON.stringify(events)}`);
    assert.match(events[0], /^clicked my-chat-.*\.json$/);

    vi.runAllTimers();
    assert.deepEqual(events.slice(1), ['released'], 'the link must be released afterwards, not leaked');
  });
});
