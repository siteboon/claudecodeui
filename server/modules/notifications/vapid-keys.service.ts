// @ts-expect-error -- web-push does not provide declarations in this project.
import webPush from 'web-push';

import { vapidKeysDb } from '../database/index.js';

let cachedKeys: ReturnType<typeof vapidKeysDb.getVapidKeys> = null;

function ensureVapidKeys() {
  cachedKeys ??= vapidKeysDb.getVapidKeys();
  if (!cachedKeys) {
    const { publicKey, privateKey } = webPush.generateVAPIDKeys();
    vapidKeysDb.createVapidKeys(publicKey, privateKey);
    cachedKeys = { publicKey, privateKey };
  }
  return cachedKeys;
}

/** Settings supplies this key to browsers registering a push subscription. */
export function getPublicKey() {
  return ensureVapidKeys().publicKey;
}

/** The server configures Web Push with the installation's key pair at startup. */
export function configureWebPush() {
  const keys = ensureVapidKeys();
  webPush.setVapidDetails(
    'mailto:noreply@claudecodeui.local',
    keys.publicKey,
    keys.privateKey
  );
  console.log('Web Push notifications configured');
}
