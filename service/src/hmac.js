'use strict';
/*
 * Shared-secret request signing, mirroring the WordPress plugin:
 *   signature = HMAC-SHA256(secret, "<unixSeconds>.<payload>") as hex.
 * Payload is the raw body for requests with a body, or
 * "<METHOD>.</path>" for bodyless (GET) requests.
 */
const crypto = require('crypto');

const DEFAULT_TOLERANCE_SEC = 300;

function sign(secret, timestampSec, payload) {
  return crypto.createHmac('sha256', String(secret))
    .update(`${timestampSec}.${payload}`)
    .digest('hex');
}

function payloadFor(method, path, body) {
  if (body !== undefined && body !== null && body !== '') return body;
  return `${String(method).toUpperCase()}.${path}`;
}

function buildHeaders(secret, method, path, body, nowMs = Date.now()) {
  const ts = Math.floor(nowMs / 1000);
  return {
    'x-cs-timestamp': String(ts),
    'x-cs-signature': sign(secret, ts, payloadFor(method, path, body)),
  };
}

function verify(secret, timestampSec, signature, payload, nowMs = Date.now(), toleranceSec = DEFAULT_TOLERANCE_SEC) {
  if (!secret) return { ok: false, reason: 'no-secret' };
  if (!timestampSec || !signature) return { ok: false, reason: 'missing-headers' };
  const ts = Number(timestampSec);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'bad-timestamp' };
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSec) return { ok: false, reason: 'stale-timestamp' };
  const expected = sign(secret, ts, payload);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).toLowerCase(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  return { ok: true };
}

module.exports = { sign, verify, buildHeaders, payloadFor, DEFAULT_TOLERANCE_SEC };
