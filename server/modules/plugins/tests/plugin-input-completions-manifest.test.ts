import assert from 'node:assert/strict';
import test from 'node:test';

import { validateManifest } from '@/modules/plugins/plugin-registry.service.js';

const base = { name: 'demo', displayName: 'Demo', entry: 'dist/index.js' };

test('inputCompletions accepts punctuation triggers and supported positions', () => {
  assert.deepEqual(validateManifest({ ...base, inputCompletions: [{ trigger: '#' }, { trigger: '!', position: 'anywhere' }] }), { valid: true });
  assert.deepEqual(validateManifest(base), { valid: true });
});

test('inputCompletions rejects reserved, non-symbol, malformed and excessive declarations', () => {
  const invalid = [
    '#', [{ trigger: '/' }], [{ trigger: '@' }], [{ trigger: 'a' }], [{ trigger: '1' }],
    [{ trigger: ' ' }], [{ trigger: '中' }], [{ trigger: 'é' }], [{ trigger: '##' }], [{ trigger: '#', position: 'middle' }],
    new Array(11).fill({ trigger: '#' }),
  ];
  for (const inputCompletions of invalid) {
    assert.equal(validateManifest({ ...base, inputCompletions }).valid, false, JSON.stringify(inputCompletions));
  }
});
