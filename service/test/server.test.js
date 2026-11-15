'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { PluginClient } = require('../src/client');
const { createServer } = require('../src/server');
const { buildHeaders } = require('../src/hmac');

const CONFIG = { port: 0, adminToken: 'admin-test-token', pollIntervalSec: 300, heartbeatStaleMin: 20, overdueGraceMin: 10, alertCooldownMin: 60 };
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'fixtures', 'heartbeat-payloads.json'), 'utf8'));

async function boot(t, fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-server-'));
  const store = new Store(path.join(dir, 'store.json'));
  const client = new PluginClient(fetchImpl || (async () => { throw new Error('no network in tests'); }), () => Date.now());
  const server = createServer({ store, client, config: CONFIG });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { store, base: `http://127.0.0.1:${server.address().port}` };
}

async function registerSite(base, url = 'https://example.com', secret = 'test-secret-123') {
  const res = await fetch(`${base}/api/sites`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.adminToken}` },
    body: JSON.stringify({ url, secret }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).site;
}

test('heartbeat intake: a correctly HMAC-signed plugin heartbeat is accepted and stored', async (t) => {
  const { store, base } = await boot(t);
  await registerSite(base);
  const body = JSON.stringify(fixtures.healthy);
  const headers = buildHeaders('test-secret-123', 'POST', '/api/heartbeat', body);
  const res = await fetch(`${base}/api/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal(res.status, 200);
  const site = store.getSite('example-com');
  assert.ok(site.lastHeartbeatAtMs > 0);
  assert.equal(site.lastStatus.cron.total_events, 12);
});

test('heartbeat intake: bad signature is rejected with 401 and stores nothing', async (t) => {
  const { store, base } = await boot(t);
  await registerSite(base);
  const body = JSON.stringify(fixtures.healthy);
  const headers = buildHeaders('wrong-secret', 'POST', '/api/heartbeat', body);
  const res = await fetch(`${base}/api/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal(res.status, 401);
  assert.equal(store.getSite('example-com').lastHeartbeatAtMs, 0);
});

test('heartbeat intake: unknown site is 404', async (t) => {
  const { base } = await boot(t);
  const body = JSON.stringify(fixtures.healthy);
  const headers = buildHeaders('test-secret-123', 'POST', '/api/heartbeat', body);
  const res = await fetch(`${base}/api/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal(res.status, 404);
});

test('admin routes require the token; dashboard renders site health', async (t) => {
  const { base } = await boot(t);
  const denied = await fetch(`${base}/`);
  assert.equal(denied.status, 401);
  await registerSite(base);
  const ok = await fetch(`${base}/`, { headers: { authorization: `Bearer ${CONFIG.adminToken}` } });
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, /example-com/);
  assert.match(html, /Cron Sentinel/);
});

test('rescue endpoint signs and forwards the instruction to the plugin', async (t) => {
  let pluginSaw = null;
  const pluginFetch = async (url, opts) => {
    pluginSaw = { url, opts };
    return { ok: true, status: 200, json: async () => ({ action: 'run_due_cron', spawn_triggered: true }) };
  };
  const { base } = await boot(t, pluginFetch);
  const site = await registerSite(base);
  const res = await fetch(`${base}/api/sites/${site.id}/rescue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.adminToken}` },
    body: JSON.stringify({ action: 'run_due_cron' }),
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.ok(pluginSaw.url.endsWith('/wp-json/cron-sentinel/v1/rescue'));
  assert.ok(pluginSaw.opts.headers['x-cs-signature'], 'rescue request is signed');
  // The signature must verify against the site secret.
  const { verify, payloadFor } = require('../src/hmac');
  const v = verify('test-secret-123', pluginSaw.opts.headers['x-cs-timestamp'], pluginSaw.opts.headers['x-cs-signature'], payloadFor('POST', '/wp-json/cron-sentinel/v1/rescue', pluginSaw.opts.body));
  assert.equal(v.ok, true);
});

test('rescue endpoint rejects unknown actions', async (t) => {
  const { base } = await boot(t);
  const site = await registerSite(base);
  const res = await fetch(`${base}/api/sites/${site.id}/rescue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.adminToken}` },
    body: JSON.stringify({ action: 'delete_everything' }),
  });
  assert.equal(res.status, 400);
});

test('healthz is open', async (t) => {
  const { base } = await boot(t);
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).service, 'cron-sentinel');
});
