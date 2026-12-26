import assert from 'node:assert/strict';
import test from 'node:test';

import { appendFilesInputTag, parseFilesInputTag } from '@/shared/image-attachments.js';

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
