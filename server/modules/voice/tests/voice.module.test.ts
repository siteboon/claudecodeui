import assert from 'node:assert/strict';
import test from 'node:test';

import { readVoiceDefaults } from '../voice.module.js';

const ENV_KEYS = [
  'VOICE_API_BASE_URL',
  'VOICE_API_KEY',
  'VOICE_STT_MODEL',
  'VOICE_TTS_MODEL',
  'VOICE_TTS_VOICE',
] as const;

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
    run();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('unset model env vars use supported defaults instead of retiring ids', () => {
  withEnv({}, () => {
    const defaults = readVoiceDefaults();
    assert.equal(defaults.sttModel, 'gpt-transcribe');
    assert.equal(defaults.ttsModel, '');
    assert.equal(defaults.ttsVoice, 'alloy');
  });
});

test('VOICE_STT_MODEL and VOICE_TTS_MODEL overrides take precedence', () => {
  withEnv({
    VOICE_API_BASE_URL: 'https://voice.example/v1/',
    VOICE_API_KEY: 'key',
    VOICE_STT_MODEL: 'whisper-large-v3',
    VOICE_TTS_MODEL: 'kokoro',
    VOICE_TTS_VOICE: 'nova',
  }, () => {
    assert.deepEqual(readVoiceDefaults(), {
      baseUrl: 'https://voice.example/v1',
      apiKey: 'key',
      sttModel: 'whisper-large-v3',
      ttsModel: 'kokoro',
      ttsVoice: 'nova',
    });
  });
});

test('a custom base URL keeps its trailing slash normalization', () => {
  withEnv({ VOICE_API_BASE_URL: 'https://voice.example/v1/' }, () => {
    assert.equal(readVoiceDefaults().baseUrl, 'https://voice.example/v1');
  });
});
