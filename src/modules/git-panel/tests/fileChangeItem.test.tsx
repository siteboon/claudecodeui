import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { beforeEach, test } from 'vitest';

import FileChangeItem from '@/modules/git-panel/changes/FileChangeItem';
import { i18n } from '@/modules/i18n';

/** What an opened row shows before its diff arrives, now that diffs load on open. */

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const renderOpenRow = (props: { diff?: string; loadError?: string }) => render(
  <FileChangeItem
    filePath="scripts/a.mjs"
    status="U"
    isMobile={false}
    isExpanded
    isSelected={false}
    wrapText={false}
    onToggleSelected={() => {}}
    onToggleExpanded={() => {}}
    onOpenFile={() => {}}
    onToggleWrapText={() => {}}
    onRequestFileAction={() => {}}
    {...props}
  />,
);

test('an opened row shows a spinner until its diff arrives', () => {
  const { container, unmount } = renderOpenRow({});
  assert.ok(container.querySelector('.animate-spin'));
  unmount();

  const loaded = renderOpenRow({ diff: '+hello' });
  assert.equal(loaded.container.querySelector('.animate-spin'), null);
  assert.ok(screen.getByText('+hello'));
});

test('an opened row says so when its diff could not be loaded', () => {
  const { container } = renderOpenRow({ loadError: 'ENOENT: no such file' });
  assert.ok(screen.getByText(/Could not load this diff\./));
  assert.ok(screen.getByText(/ENOENT: no such file/));
  assert.equal(container.querySelector('.animate-spin'), null);
});
