import assert from 'node:assert/strict';
import test from 'node:test';

import { createViewerAccess } from '../browser-use.viewer-access.js';

function createAccess() {
  const clock = { now: 1_000 };
  const access = createViewerAccess({ ticketTtlMs: 60, grantTtlMs: 1_000, now: () => clock.now });
  return { access, clock };
}

test('a ticket is swapped for a grant exactly once', () => {
  const { access } = createAccess();
  const ticket = access.issueTicket('one');

  assert.equal(access.hasGrant('one', ticket), false, 'a ticket is not a grant');
  const grant = access.redeemTicket('one', ticket);
  assert.ok(grant);
  assert.notEqual(grant, ticket);
  assert.equal(access.hasGrant('one', grant), true);
  assert.equal(access.redeemTicket('one', ticket), null);
  assert.equal(access.redeemTicket('one', grant), null, 'a grant is not a ticket');
});

test('tickets and grants belong to one session', () => {
  const { access } = createAccess();
  const ticket = access.issueTicket('one');
  access.issueTicket('two');

  assert.equal(access.redeemTicket('two', ticket), null);
  const grant = access.redeemTicket('one', ticket);
  assert.ok(grant);
  assert.equal(access.hasGrant('two', grant), false);
});

test('tickets and grants expire', () => {
  const { access, clock } = createAccess();
  const lateTicket = access.issueTicket('one');
  clock.now += 60;
  assert.equal(access.redeemTicket('one', lateTicket), null);

  const grant = access.redeemTicket('one', access.issueTicket('one'));
  assert.ok(grant);
  clock.now += 999;
  assert.equal(access.hasGrant('one', grant), true);
  clock.now += 1;
  assert.equal(access.hasGrant('one', grant), false);
});

test('a second viewer keeps the first one open, and closing the session ends both', () => {
  const { access } = createAccess();
  const laptop = access.redeemTicket('one', access.issueTicket('one'));
  const phone = access.redeemTicket('one', access.issueTicket('one'));
  const unusedTicket = access.issueTicket('one');
  assert.ok(laptop && phone);
  assert.equal(access.hasGrant('one', laptop), true);
  assert.equal(access.hasGrant('one', phone), true);

  access.revokeSession('one');
  assert.equal(access.hasGrant('one', laptop), false);
  assert.equal(access.hasGrant('one', phone), false);
  assert.equal(access.redeemTicket('one', unusedTicket), null);
});
