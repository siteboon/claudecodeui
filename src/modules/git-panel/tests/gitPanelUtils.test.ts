import assert from 'node:assert/strict';

import { test } from 'vitest';

import { classifyDiffLines, parseCommitFiles } from '@/modules/git-panel/utils/gitPanelUtils';

// A changed SQL comment ("-- old rate") reads "--- old rate" in the diff, like a file header.
const SQL_DIFF = [
  'diff --git a/a.sql b/a.sql',
  'index b401aaf..d1b1ac5 100644',
  '--- a/a.sql',
  '+++ b/a.sql',
  '@@ -1,2 +1,2 @@',
  '--- old rate',
  '+-- new rate',
  ' SELECT 1;',
];

test('a changed line that starts with -- is a change, a file header is not', () => {
  const kinds = ['other', 'other', 'other', 'other', 'hunk', 'deletion', 'addition', 'other'];

  assert.deepEqual(classifyDiffLines(SQL_DIFF), kinds);
  // The next file starts with headers again.
  assert.deepEqual(classifyDiffLines([...SQL_DIFF, ...SQL_DIFF]), [...kinds, ...kinds]);
});

test('commit totals count a changed line that starts with --', () => {
  const { totalInsertions, totalDeletions } = parseCommitFiles(SQL_DIFF.join('\n'));

  assert.deepEqual({ totalInsertions, totalDeletions }, { totalInsertions: 1, totalDeletions: 1 });
});
