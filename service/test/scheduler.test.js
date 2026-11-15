'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { PluginClient } = require('../src/client');
const { Scheduler } = require('../src/scheduler');

const CONFIG = { pollIntervalSec: 300, heartbeatStaleMin: 20, overdueGraceMin: 10, alertCooldownMin: 60 };
const MIN = 60_000;
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'fixtures', 'heartbeat-payloads.json'), 'utf8'));

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sched-'));
  return new Store(path.join(dir, 'store.json'));
}

// Scripted fetch: answers the plugin /status route with the given
// payload, wp-cron pings with 200. No network anywhere.
function fetchReturning(statusPayload, { failStatus = false } = {}) {
  return async (url) => {
    if (url.includes('/wp-cron.php')) return { ok: true, status: 200, json: async () => ({}) };
    if (url.includes('/wp-json/cron-sentinel/v1/status')) {
      if (failStatus) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, json: async () => statusPayload };
    }
    throw new Error(`unexpected url ${url}`);
  };
}

function recordingNotifier(sent) {
  return { name: 'recording', send: async (alert) => { sent.push(alert); return { sent: true, detail: 'recorded' }; } };
}

function makeScheduler(store, fetchImpl, sent, nowFn) {
  return new Scheduler({
    store,
    client: new PluginClient(fetchImpl, nowFn),
    notifiers: [recordingNotifier(sent)],
    config: CONFIG,
    nowFn,
  });
}

function register(store, nowMs, overrides = {}) {
  store.upsertSite({
    id: 'shop-example-com', url: 'https://shop.example.com', secret: 'site-secret',
    createdAtMs: nowMs - 24 * 60 * MIN, lastHeartbeatAtMs: nowMs, lastOkAtMs: nowMs,
    lastPollOk: true, lastStatus: null, overdueSinceMs: 0, ...overrides,
  });
}

test('healthy poll: no alerts, site marked ok, overdue tracking cleared', async () => {
  const store = tmpStore();
  const sent = [];
  let now = 1_763_200_000_000;
  register(store, now);
  const sched = makeScheduler(store, fetchReturning(fixtures.healthy), sent, () => now);
  const r = await sched.tickSite('shop-example-com');
  assert.equal(r.poll.ok, true);
  assert.equal(r.firing.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(store.getSite('shop-example-com').overdueSinceMs, 0);
});

test('overdue events: first sighting starts the clock, alert fires only after grace, once per cooldown', async () => {
  const store = tmpStore();
  const sent = [];
  let now = 1_763_200_000_000;
  register(store, now);
  const sched = makeScheduler(store, fetchReturning(fixtures.overdue), sent, () => now);

  const overdueSends = () => sent.filter((a) => a.rule === 'overdue-events').length;
  const r1 = await sched.tickSite('shop-example-com');
  assert.equal(overdueSends(), 0, 'no alert on first sighting');
  assert.equal(store.getSite('shop-example-com').overdueSinceMs, now);

  now += 10 * MIN; // exactly at grace
  const r2 = await sched.tickSite('shop-example-com');
  assert.equal(overdueSends(), 1);
  assert.ok(r2.firing.some((a) => a.rule === 'overdue-events'));

  now += 30 * MIN; // still firing, inside cooldown (heartbeat-stale may
  // also fire in this window — it is a separate rule with its own key)
  await sched.tickSite('shop-example-com');
  assert.equal(overdueSends(), 1, 'cooldown suppresses the repeat');

  now += 31 * MIN; // past the 60-minute cooldown
  await sched.tickSite('shop-example-com');
  assert.equal(overdueSends(), 2, 'alert re-sends after cooldown');
});

test('overdue clearing resolves the alert state', async () => {
  const store = tmpStore();
  const sent = [];
  let now = 1_763_200_000_000;
  register(store, now, { overdueSinceMs: now - 30 * MIN });
  const sched = makeScheduler(store, fetchReturning(fixtures.overdue), sent, () => now);
  await sched.tickSite('shop-example-com');
  assert.equal(sent.length, 1);
  assert.ok(store.getAlertState('shop-example-com:overdue-events'));

  const sched2 = makeScheduler(store, fetchReturning(fixtures.healthy), sent, () => now);
  const r = await sched2.tickSite('shop-example-com');
  assert.deepEqual(r.resolved, ['shop-example-com:overdue-events']);
  assert.equal(store.getAlertState('shop-example-com:overdue-events'), null);
});

test('unreachable site: poll failure + stale last-ok produces site-unreachable and heartbeat-stale', async () => {
  const store = tmpStore();
  const sent = [];
  let now = 1_763_200_000_000;
  register(store, now, { lastHeartbeatAtMs: now - 45 * MIN, lastOkAtMs: now - 45 * MIN });
  const sched = makeScheduler(store, fetchReturning(null, { failStatus: true }), sent, () => now);
  const r = await sched.tickSite('shop-example-com');
  assert.equal(r.poll.ok, false);
  const rules = sent.map((a) => a.rule);
  assert.ok(rules.includes('site-unreachable'));
  assert.ok(rules.includes('heartbeat-stale'));
});

test('loopback-broken fixture payload triggers the loopback alert on poll', async () => {
  const store = tmpStore();
  const sent = [];
  let now = 1_763_200_000_000;
  register(store, now, { overdueSinceMs: now - 30 * MIN });
  const sched = makeScheduler(store, fetchReturning(fixtures.loopback_broken), sent, () => now);
  await sched.tickSite('shop-example-com');
  assert.ok(sent.some((a) => a.rule === 'loopback-broken'));
});
