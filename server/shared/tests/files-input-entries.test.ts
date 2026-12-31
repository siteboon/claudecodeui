import assert from 'node:assert/strict';
import test from 'node:test';

import { appendFilesInputTag, appendImagesInputTag, parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';

/**
 * After a reload a message listed more files than were sent, with odd names:
 * the history reader split an entry wherever its name held " N. ".
 */

test('names with " 2. " in them come back as one file each', () => {
  const files = [
    { path: '/home/u/.cloudcli/assets/1-2-____.pdf', name: 'Отчёт 2. версия.pdf' },
    { path: '/home/u/.cloudcli/assets/3-4-1._.txt', name: 'Глава 1. Введение.txt' },
  ];
  const parsed = parseFilesInputTag(appendFilesInputTag('Посмотри файлы', files));
  assert.equal(parsed.text, 'Посмотри файлы');
  assert.deepEqual(parsed.attachments, files);
});

test('the Windows-flattened single-line form still splits only at real entries', () => {
  const flattened = 'Look\n<files_input> The user attached 2 file(s). 1. C:/a/1-2-x.pdf (original name: Часть 1. План.pdf) 2. C:/a/3-4-y.txt (original name: y.txt)</files_input>';
  const parsed = parseFilesInputTag(flattened);
  assert.deepEqual(parsed.attachments, [
    { path: 'C:/a/1-2-x.pdf', name: 'Часть 1. План.pdf' },
    { path: 'C:/a/3-4-y.txt', name: 'y.txt' },
  ]);
});

test('a long flattened block is read without searching it again and again', () => {
  const open = '(original name: '.repeat(30_000);
  const many = Array.from({ length: 5_000 }, (_, index) => `${index + 1}. f${index}.png`).join(' ');
  for (const entries of [`1. ${open} 2. b.png`, many]) {
    const started = performance.now();
    parseFilesInputTag(`Look <files_input> ${entries} </files_input>`);
    assert.ok(performance.now() - started < 1_000);
  }
});

test('both flattened blocks keep relative paths and numbers inside names', () => {
  const blocks = [
    { append: appendFilesInputTag, parse: parseFilesInputTag },
    { append: appendImagesInputTag, parse: parseImagesInputTag },
  ];
  const cases = [
    [{ path: '.cloudcli/assets/shot.png' }],
    [{ path: 'a.png' }, { path: 'b.png', name: 'b.png' }],
    [{ path: 'C:/s/a.png' }, { path: 'b.png' }],
    [{ path: 'C:/a/x.pdf', name: 'Ver 2. ~draft.pdf' }],
    [{ path: 'C:/a/x.pdf', name: 'Ver 2. ~draft.pdf' }, { path: 'C:/a/y.pdf', name: 'Ver 3. C:/z.pdf' }],
    // The block says there is one file, so its own " 2. " starts nothing.
    [{ path: 'C:/My 2. docs/a.png' }],
    [{ path: 'C:/My 2. docs/a.png', name: 'a.png' }, { path: 'C:/b.png', name: 'b.png' }],
    [{ path: 'a.png' }, { path: 'b.png', name: 'Ver 3. b.png' }, { path: 'c.png' }],
    [{ path: 'C:/line\u2028break.png' }, { path: 'C:/b.png' }],
  ];
  for (const { append, parse } of blocks) {
    for (const files of cases) {
      const parsed = parse(append('Look', files).replace(/\n/g, ' '));
      assert.equal(parsed.text, 'Look');
      assert.deepEqual(parsed.attachments, files);
    }
  }
});
