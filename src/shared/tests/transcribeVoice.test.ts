import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

import { transcribeVoice } from '@/shared/api';
import { VOICE_CONFIG_STORAGE_KEY } from '@/shared/voiceConfig';

/**
 * With a custom backend URL the browser posts straight to it, so the model it
 * names when the field is left empty is the one the backend receives. OpenAI
 * shuts `whisper-1` down on February 26, 2027 and recommends `gpt-transcribe`
 * on the same /audio/transcriptions endpoint; local servers such as Speaches
 * and LocalAI only answer to the `whisper-1` alias.
 */

let lastUrl = '';
let lastBody: FormData | undefined;

beforeEach(() => {
  localStorage.clear();
  lastUrl = '';
  lastBody = undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    lastUrl = url;
    lastBody = init?.body as FormData;
    return new Response(JSON.stringify({ text: 'hello' }), { status: 200 });
  }));
});

const transcribeWith = async (config: Record<string, string>) => {
  localStorage.setItem(VOICE_CONFIG_STORAGE_KEY, JSON.stringify(config));
  await transcribeVoice(new Blob(['audio'], { type: 'audio/webm' }), 'clip.webm');
};

test('OpenAI without a model set gets gpt-transcribe', async () => {
  await transcribeWith({ baseUrl: 'https://api.openai.com/v1', sttModel: '' });

  assert.equal(lastUrl, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(lastBody?.get('model'), 'gpt-transcribe');
});

test('a local server without a model set keeps whisper-1', async () => {
  await transcribeWith({ baseUrl: 'http://localhost:8000/v1', sttModel: '' });

  assert.equal(lastBody?.get('model'), 'whisper-1');
});

test('a model the user set is sent as is', async () => {
  await transcribeWith({ baseUrl: 'https://api.openai.com/v1', sttModel: 'whisper-large-v3' });

  assert.equal(lastBody?.get('model'), 'whisper-large-v3');
});
