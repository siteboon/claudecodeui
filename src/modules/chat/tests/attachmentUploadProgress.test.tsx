import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { afterEach, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import AttachmentUploadProgress from '@/modules/chat/composer/AttachmentUploadProgress';

const MB = 1024 * 1024;

afterEach(async () => {
  await i18n.changeLanguage('en');
});

test('the bar shows the megabytes sent and the share of the upload', async () => {
  await i18n.changeLanguage('en');
  render(<AttachmentUploadProgress progress={{ sent: 1.5 * MB, total: 6 * MB }} />);

  assert.ok(screen.getByText('Uploading files: 1.5 of 6.0 MB · 25%'));
  assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '25');
});

test('once every byte is out it says the server is saving the files', async () => {
  await i18n.changeLanguage('en');
  render(<AttachmentUploadProgress progress={{ sent: 6 * MB, total: 6 * MB }} />);

  assert.ok(screen.getByText('Files sent, the server is saving them…'));
  assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '100');
});

test('the text is translated', async () => {
  await i18n.changeLanguage('ru');
  render(<AttachmentUploadProgress progress={{ sent: 2.8 * MB, total: 3 * MB }} />);

  assert.ok(screen.getByText('Загрузка файлов: 2,8 из 3,0 МБ · 93%'));
});
