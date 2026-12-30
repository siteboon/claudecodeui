import assert from 'node:assert/strict';
import test from 'node:test';

import { createSettingsService } from '../settings.service.js';

type Dependencies = Parameters<typeof createSettingsService>[0];

function dependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    apiKeys: { list: () => [], create: () => ({}), remove: () => false, toggle: () => false },
    credentials: { list: () => [], create: () => ({}), remove: () => false, toggle: () => false },
    notifications: {
      getPreferences: () => undefined,
      updatePreferences: () => ({}),
      createEnabledEvent: () => ({}),
      notifyUser: () => undefined,
    },
    pushSubscriptions: { save: () => undefined, remove: () => undefined, count: () => 0 },
    getVapidPublicKey: () => null,
    ...overrides,
  };
}

test('listApiKeys redacts secret values through the service boundary', () => {
  const service = createSettingsService(dependencies({
    apiKeys: {
      list: () => [{ id: 1, api_key: '1234567890-secret' }],
      create: () => ({}), remove: () => false, toggle: () => false,
    },
  }));
  assert.equal(service.listApiKeys(1).apiKeys[0]?.api_key, '1234567890...');
});

test('subscribeToPush persists the subscription and enables Web Push', () => {
  const operations: string[] = [];
  const service = createSettingsService(dependencies({
    pushSubscriptions: {
      save: (_id, endpoint) => operations.push(`save:${endpoint}`),
      remove: () => undefined,
      count: () => 1,
    },
    notifications: {
      getPreferences: () => ({ channels: { webPush: false } }),
      updatePreferences: () => { operations.push('preferences'); return {}; },
      createEnabledEvent: () => ({ code: 'push.enabled' }),
      notifyUser: () => { operations.push('notify'); },
    },
  }));

  service.subscribeToPush(1, {
    endpoint: 'https://push.example.test',
    keys: { p256dh: 'key', auth: 'auth' },
  });
  assert.deepEqual(operations, ['save:https://push.example.test', 'preferences', 'notify']);
});

function unsubscribeWith(remaining: number) {
  const operations: string[] = [];
  const service = createSettingsService(dependencies({
    pushSubscriptions: {
      save: () => undefined,
      remove: (endpoint) => { operations.push(`remove:${endpoint}`); },
      count: () => remaining,
    },
    notifications: {
      getPreferences: () => ({ channels: { webPush: true } }),
      updatePreferences: (_id, preferences) => {
        operations.push(`webPush:${String(preferences.channels?.webPush)}`);
        return {};
      },
      createEnabledEvent: () => ({}),
      notifyUser: () => undefined,
    },
  }));
  service.unsubscribeFromPush(1, 'https://push.example.test');
  return operations;
}

test('unsubscribeFromPush turns Web Push off with the last subscription', () => {
  assert.deepEqual(unsubscribeWith(0), ['remove:https://push.example.test', 'webPush:false']);
});

test('unsubscribeFromPush leaves Web Push on while other subscriptions remain', () => {
  assert.deepEqual(unsubscribeWith(2), ['remove:https://push.example.test']);
});

test('saving preferences cannot switch Web Push off while subscriptions exist, or on without one', () => {
  const saved: unknown[] = [];
  const serviceWith = (remaining: number) => createSettingsService(dependencies({
    pushSubscriptions: { save: () => undefined, remove: () => undefined, count: () => remaining },
    notifications: {
      getPreferences: () => undefined,
      updatePreferences: (_id, preferences) => { saved.push(preferences.channels); return {}; },
      createEnabledEvent: () => ({}),
      notifyUser: () => undefined,
    },
  }));

  serviceWith(1).updateNotificationPreferences(1, { channels: { webPush: false, sound: true } });
  serviceWith(0).updateNotificationPreferences(1, { channels: { webPush: true, sound: false } });
  assert.deepEqual(saved, [{ webPush: true, sound: true }, { webPush: false, sound: false }]);
});
