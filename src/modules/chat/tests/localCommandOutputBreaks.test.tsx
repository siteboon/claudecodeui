import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';

// Claude Code's /usage prints one figure per line; as Markdown those lines
// would run together into a single paragraph.
const USAGE = 'Current week (all models): 85% used\nCurrent week (Fable): 0% used';

test('terminal output keeps its line breaks', () => {
  const { container } = render(<StreamingMarkdown content={USAGE} isStreaming={false} breaks />);
  assert.equal(container.querySelectorAll('br').length, 1);
});

test('a reply without the flag reads as ordinary Markdown', () => {
  const { container } = render(<StreamingMarkdown content={USAGE} isStreaming={false} />);
  assert.equal(container.querySelectorAll('br').length, 0);
});
