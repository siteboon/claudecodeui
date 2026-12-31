import assert from 'node:assert/strict';
import { File } from 'node:buffer';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import { BotProfileImport } from '@/modules/bots/BotProfileImport';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function openImport() {
  const apply = vi.fn();
  render(<BotProfileImport onApply={apply} />);
  fireEvent.click(screen.getByText('label'));
  const choose = (...files: File[]) => fireEvent.change(screen.getByLabelText('label'), { target: { files } });
  return { apply, choose };
}

test('both files are reviewed as plain text and applied together only on request', async () => {
  const { apply, choose } = openImport();
  choose(new File(['기억'], 'MEMORY.md'), new File(['<strong>Review</strong>'], 'SOUL.md'));
  await screen.findByText('기억');
  assert.ok(screen.getByText('<strong>Review</strong>'));
  assert.ok(screen.getByText('SOUL.md'));
  assert.ok(screen.getByText('MEMORY.md'));
  assert.equal(apply.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'apply' }));
  assert.deepEqual(apply.mock.calls, [[{ role: '<strong>Review</strong>', memory: '기억' }]]);
  assert.equal(screen.queryByText('기억'), null);
});

test('discard leaves the draft alone and a single file updates only its field', async () => {
  const { apply, choose } = openImport();
  choose(new File(['Draft'], 'SOUL.md'));
  fireEvent.click(await screen.findByRole('button', { name: 'cancel' }));
  assert.equal(apply.mock.calls.length, 0);
  choose(new File(['Notes'], 'MEMORY.md'));
  fireEvent.click(await screen.findByRole('button', { name: 'apply' }));
  assert.deepEqual(apply.mock.calls, [[{ memory: 'Notes' }]]);
});

test('a rejected selection clears the previous preview and never partially imports', async () => {
  const { apply, choose } = openImport();
  const role = new File(['Role'], 'SOUL.md');
  choose(role);
  await screen.findByText('Role');
  choose(role, new File(['api_key = example'], 'MEMORY.md'));
  assert.equal((await screen.findByRole('alert')).textContent, 'secret');
  assert.equal(screen.queryByText('Role'), null);
  assert.equal(screen.queryByText(/example/), null);
  assert.equal(screen.queryByRole('button', { name: 'apply' }), null);
  assert.equal(apply.mock.calls.length, 0);
});

test('only unique, bounded UTF-8 profile files can be imported', async () => {
  const { apply, choose } = openImport();
  const role = new File(['Role'], 'SOUL.md');
  for (const files of [
    [role, role], [new File(['Notes'], 'OTHER.md')], [new File(['a'.repeat(8001)], 'SOUL.md')],
    [new File(['가'.repeat(32001)], 'MEMORY.md')], [new File([new Uint8Array([255])], 'SOUL.md')],
    [new File(['a\0b'], 'SOUL.md')], [new File([' '], 'MEMORY.md')],
  ]) {
    choose(...files);
    assert.equal((await screen.findByRole('alert')).textContent, 'invalid');
    assert.equal(screen.queryByRole('button', { name: 'apply' }), null);
  }
  assert.equal(apply.mock.calls.length, 0);
});
