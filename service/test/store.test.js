'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-store-'));
  return path.join(dir, 'store.json');
}

test('store persists sites across instances', () => {
  const file = tmpStore();
  const a = new Store(file);
  a.upsertSite({ id: 'example-com', url: 'https://example.com', secret: 's1', createdAtMs: 1000 });
  const b = new Store(file);
  assert.equal(b.getSite('example-com').url, 'https://example.com');
  assert.equal(b.getSite('example-com').secret, 's1');
});

test('race regression: two instances interleaving transactions lose no updates', () => {
  // Mirrors the SameTree store race: the HTTP server and the scheduler
  // are separate Store instances over one file. Without reload-before-
  // write inside a lock, the second writer clobbers the first.
  const file = tmpStore();
  const server = new Store(file);
  const scheduler = new Store(file);
  server.upsertSite({ id: 'a', url: 'https://a.example', secret: 'sa', createdAtMs: 1 });
  scheduler.upsertSite({ id: 'b', url: 'https://b.example', secret: 'sb', createdAtMs: 2 });
  server.setAlertState('a:heartbeat-stale', { siteId: 'a', rule: 'heartbeat-stale', lastSentAtMs: 5, activeSinceMs: 5 });
  scheduler.appendEvent({ atMs: 9, siteId: 'b', kind: 'heartbeat', detail: 'overdue=0' });

  const fresh = new Store(file);
  assert.ok(fresh.getSite('a'), 'site a survived');
  assert.ok(fresh.getSite('b'), 'site b survived');
  assert.equal(fresh.getAlertState('a:heartbeat-stale').lastSentAtMs, 5);
  assert.equal(fresh.recentEvents(10).length, 1);
  assert.equal(fresh.recentEvents(10)[0].siteId, 'b');
});

test('updateSite merges patches and returns null for unknown sites', () => {
  const file = tmpStore();
  const s = new Store(file);
  s.upsertSite({ id: 'x', url: 'https://x.example', secret: 'sx' });
  const updated = s.updateSite('x', { lastPollOk: true });
  assert.equal(updated.lastPollOk, true);
  assert.equal(updated.url, 'https://x.example');
  assert.equal(s.updateSite('nope', { lastPollOk: true }), null);
});

test('saved file is always complete valid JSON (atomic write)', () => {
  const file = tmpStore();
  const s = new Store(file);
  s.upsertSite({ id: 'y', url: 'https://y.example', secret: 'sy' });
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.sites.y.url, 'https://y.example');
  assert.equal(fs.existsSync(file + '.lock'), false, 'lock released after transaction');
});
