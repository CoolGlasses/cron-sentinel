'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sign, verify, buildHeaders, payloadFor } = require('../src/hmac');

const SECRET = 'test-secret-123';
const BODY = '{"site_url":"https://example.com","wp_version":"6.7.1"}';
// Known-answer vectors, computed once with node:crypto over
// "1763200000." + payload — independent of the implementation under test.
const BODY_VECTOR = 'a7b2ebefb57b06defe0ac8fdc19d3c02d0b4b04414c08907e878f653189d4160';
const GET_VECTOR = 'c45dcaa72a0d80d3c386b6639f1bdb2a97ebda62c575e4f9b8e061e4f748d593';
const TS = 1763200000;
const AT = TS * 1000;

test('sign matches the known-answer vector for a heartbeat body', () => {
  assert.equal(sign(SECRET, TS, BODY), BODY_VECTOR);
});

test('sign matches the known-answer vector for a bodyless GET', () => {
  assert.equal(sign(SECRET, TS, payloadFor('GET', '/wp-json/cron-sentinel/v1/status', '')), GET_VECTOR);
});

test('verify accepts a correctly signed heartbeat', () => {
  assert.deepEqual(verify(SECRET, TS, BODY_VECTOR, BODY, AT), { ok: true });
});

test('verify rejects a tampered body', () => {
  const v = verify(SECRET, TS, BODY_VECTOR, BODY.replace('6.7.1', '6.7.2'), AT);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'bad-signature');
});

test('verify rejects the wrong secret', () => {
  const v = verify('other-secret', TS, BODY_VECTOR, BODY, AT);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'bad-signature');
});

test('verify rejects timestamps outside tolerance (boundary: exactly 300s passes, 301 fails)', () => {
  assert.equal(verify(SECRET, TS, BODY_VECTOR, BODY, AT + 300_000).ok, true);
  assert.equal(verify(SECRET, TS, BODY_VECTOR, BODY, AT + 301_000).reason, 'stale-timestamp');
  assert.equal(verify(SECRET, TS, BODY_VECTOR, BODY, AT - 301_000).reason, 'stale-timestamp');
});

test('verify rejects missing headers and unknown secret', () => {
  assert.equal(verify(SECRET, null, null, BODY, AT).reason, 'missing-headers');
  assert.equal(verify('', TS, BODY_VECTOR, BODY, AT).reason, 'no-secret');
});

test('buildHeaders round-trips through verify', () => {
  const headers = buildHeaders(SECRET, 'POST', '/api/heartbeat', BODY, AT);
  assert.equal(headers['x-cs-timestamp'], String(TS));
  const v = verify(SECRET, headers['x-cs-timestamp'], headers['x-cs-signature'], payloadFor('POST', '/api/heartbeat', BODY), AT);
  assert.equal(v.ok, true);
});
