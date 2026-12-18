import assert from 'node:assert/strict';
import test from 'node:test';

import { createPromptSuggestionsService } from '@/modules/providers/services/prompt-suggestions.service.js';

const newService = () => {
  const notified: unknown[] = [];
  return { service: createPromptSuggestionsService((event) => { notified.push(event); }), notified };
};

test('clearing a stored suggestion tells every open client', () => {
  const { service, notified } = newService();
  service.set('s1', 'Run the tests');

  assert.equal(service.clear('s1'), true);
  assert.deepEqual(notified, [{ kind: 'prompt_suggestion', sessionId: 's1', content: null, provider: 'claude' }]);
});

test('clearing a session with nothing stored stays quiet', () => {
  const { service, notified } = newService();
  assert.equal(service.clear('s1'), false);
  assert.deepEqual(notified, []);
});

test('a pending wait ends when its own run settles it, times out or a turn starts', () => {
  const { service } = newService();
  const wait = service.markPending('s1');
  assert.equal(service.isPending('s1'), true);
  service.set('s1', 'Next');
  service.clearPending('s1', wait);
  assert.equal(service.isPending('s1'), false);

  service.clearPending('s2', service.markPending('s2'));
  assert.equal(service.isPending('s2'), false);

  service.markPending('s3');
  service.clear('s3');
  assert.equal(service.isPending('s3'), false);
});

test('an older run ending its wait leaves a newer run\'s wait alone', () => {
  const { service } = newService();
  const older = service.markPending('s1');
  // A new turn starts and its run waits for its own suggestion.
  service.clear('s1');
  service.markPending('s1');

  service.clearPending('s1', older);
  assert.equal(service.isPending('s1'), true);
});

test('a suggestion pushed out of the store tells every open client', () => {
  const { service, notified } = newService();
  for (let index = 0; index <= 500; index += 1) service.set(`s${index}`, 'text');

  assert.equal(service.get('s0'), null);
  assert.deepEqual(notified, [{ kind: 'prompt_suggestion', sessionId: 's0', content: null, provider: 'claude' }]);
});

test('blank text is not stored', () => {
  const { service } = newService();
  service.set('s1', '   ');
  assert.equal(service.get('s1'), null);
});
