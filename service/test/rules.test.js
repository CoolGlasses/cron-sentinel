'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateSite, planAlertActions } = require('../src/rules');

const CONFIG = { heartbeatStaleMin: 20, overdueGraceMin: 10, alertCooldownMin: 60 };
const NOW = 1_763_200_000_000; // fixed clock
const MIN = 60_000;

function baseSite(overrides = {}) {
  return {
    id: 'example-com',
    url: 'https://example.com',
    createdAtMs: NOW - 24 * 60 * MIN,
    lastHeartbeatAtMs: NOW,
    lastOkAtMs: NOW,
    lastPollOk: true,
    lastStatus: { cron: { overdue_events: 0 }, loopback: { ok: true } },
    overdueSinceMs: 0,
    ...overrides,
  };
}
const rulesOf = (site) => evaluateSite(site, NOW, CONFIG).map((a) => a.rule);

test('healthy site fires nothing', () => {
  assert.deepEqual(rulesOf(baseSite()), []);
});

test('heartbeat-stale boundary: exactly at threshold does NOT fire, 1ms past does', () => {
  assert.deepEqual(rulesOf(baseSite({ lastHeartbeatAtMs: NOW - 20 * MIN })), []);
  assert.ok(rulesOf(baseSite({ lastHeartbeatAtMs: NOW - 20 * MIN - 1 })).includes('heartbeat-stale'));
});

test('overdue-events boundary: fires exactly at grace, not 1ms before', () => {
  const status = { cron: { overdue_events: 2 }, loopback: { ok: true } };
  const atGrace = baseSite({ lastStatus: status, overdueSinceMs: NOW - 10 * MIN });
  assert.ok(rulesOf(atGrace).includes('overdue-events'));
  const beforeGrace = baseSite({ lastStatus: status, overdueSinceMs: NOW - 10 * MIN + 1 });
  assert.ok(!rulesOf(beforeGrace).includes('overdue-events'));
});

test('overdue count of zero never fires overdue-events, however old', () => {
  const site = baseSite({ overdueSinceMs: NOW - 999 * MIN });
  assert.ok(!rulesOf(site).includes('overdue-events'));
});

test('overdue without an overdueSince timestamp does not fire (not yet observed sustained)', () => {
  const site = baseSite({ lastStatus: { cron: { overdue_events: 3 }, loopback: { ok: true } }, overdueSinceMs: 0 });
  assert.ok(!rulesOf(site).includes('overdue-events'));
});

test('loopback-broken fires only when loopback.ok is exactly false', () => {
  const broken = baseSite({ lastStatus: { cron: { overdue_events: 0 }, loopback: { ok: false, detail: 'HTTP 500' } } });
  assert.ok(rulesOf(broken).includes('loopback-broken'));
  const unknown = baseSite({ lastStatus: { cron: { overdue_events: 0 }, loopback: {} } });
  assert.ok(!rulesOf(unknown).includes('loopback-broken'));
});

test('site-unreachable: failed poll + stale last-ok fires; failed poll with recent ok does not', () => {
  const down = baseSite({ lastPollOk: false, lastOkAtMs: NOW - 20 * MIN });
  assert.ok(rulesOf(down).includes('site-unreachable'));
  const flaky = baseSite({ lastPollOk: false, lastOkAtMs: NOW - 5 * MIN });
  assert.ok(!rulesOf(flaky).includes('site-unreachable'));
  const okPoll = baseSite({ lastPollOk: true, lastOkAtMs: NOW - 60 * MIN });
  assert.ok(!rulesOf(okPoll).includes('site-unreachable'));
});

test('alerts carry site id, key, severity and a human message', () => {
  const [a] = evaluateSite(baseSite({ lastHeartbeatAtMs: NOW - 21 * MIN }), NOW, CONFIG);
  assert.equal(a.siteId, 'example-com');
  assert.equal(a.key, 'example-com:heartbeat-stale');
  assert.equal(a.severity, 'critical');
  assert.match(a.message, /example\.com/);
});

test('cooldown planner: new alert sends, repeat inside cooldown is suppressed, after cooldown resends', () => {
  const firing = [{ key: 's:heartbeat-stale', siteId: 's', rule: 'heartbeat-stale' }];
  assert.equal(planAlertActions(firing, {}, NOW, 60).toSend.length, 1);
  const state = { 's:heartbeat-stale': { lastSentAtMs: NOW - 59 * MIN } };
  assert.equal(planAlertActions(firing, state, NOW, 60).toSend.length, 0);
  const stateOld = { 's:heartbeat-stale': { lastSentAtMs: NOW - 60 * MIN } };
  assert.equal(planAlertActions(firing, stateOld, NOW, 60).toSend.length, 1, 'exactly at cooldown resends');
});

test('cooldown planner reports resolved alerts', () => {
  const state = { 's:overdue-events': { lastSentAtMs: NOW - 5 * MIN } };
  const { toSend, toResolve } = planAlertActions([], state, NOW, 60);
  assert.equal(toSend.length, 0);
  assert.deepEqual(toResolve, ['s:overdue-events']);
});
