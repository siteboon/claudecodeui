import { beforeEach, expect, test, vi } from 'vitest';

import { synthesizeVoice, transcribeVoice } from '@/shared/api';
import { VOICE_CONFIG_STORAGE_KEY } from '@/shared/voiceConfig';

const write = (config: Record<string, unknown>) => {
  localStorage.setItem(VOICE_CONFIG_STORAGE_KEY, JSON.stringify(config));
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
});

test('direct transcription does not default to the retiring whisper-1 id', async () => {
  write({ baseUrl: 'https://api.openai.com/v1', sttModel: '', ttsModel: '' });

  await transcribeVoice(new Blob(['audio']), 'recording.webm');

  const [url, init] = vi.mocked(fetch).mock.calls[0];
  const body = init?.body;
  expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
  expect(body).toBeInstanceOf(FormData);
  expect((body as FormData).get('model')).toBe('gpt-transcribe');
});

test('direct speech does not default to the retiring tts-1 id', async () => {
  write({ baseUrl: 'https://api.openai.com/v1', sttModel: '', ttsModel: '' });

  await synthesizeVoice('Hello', new AbortController().signal);

  const [url, init] = vi.mocked(fetch).mock.calls[0];
  const body = init?.body;
  expect(url).toBe('https://api.openai.com/v1/audio/speech');
  expect(JSON.parse(String(body)).model).toBe('');
});

test('direct requests send user-configured model ids unchanged', async () => {
  write({
    baseUrl: 'https://voice.example/v1',
    sttModel: 'whisper-large-v3',
    ttsModel: 'kokoro',
    ttsVoice: 'nova',
  });

  await transcribeVoice(new Blob(['audio']), 'recording.webm');
  await synthesizeVoice('Hello', new AbortController().signal);

  const calls = vi.mocked(fetch).mock.calls;
  const sttBody = calls[0][1]?.body;
  const ttsBody = calls[1][1]?.body;
  expect(sttBody).toBeInstanceOf(FormData);
  expect((sttBody as FormData).get('model')).toBe('whisper-large-v3');
  expect(JSON.parse(String(ttsBody))).toMatchObject({ model: 'kokoro', voice: 'nova' });
});
