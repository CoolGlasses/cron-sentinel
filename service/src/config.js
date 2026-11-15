'use strict';
const path = require('path');

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function boolFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function starttlsFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'off' || v === 'false' || v === '0' || v === 'no') return 'off';
  if (v === 'require' || v === 'required') return 'require';
  return 'opportunistic';
}

function loadConfig(env = process.env) {
  return {
    port: intFromEnv('PORT', 8787),
    adminToken: env.ADMIN_TOKEN || 'dev-admin-token',
    storePath: env.STORE_PATH || path.join(__dirname, '..', 'data', 'store.json'),
    pollIntervalSec: intFromEnv('POLL_INTERVAL_SEC', 300),
    heartbeatStaleMin: intFromEnv('HEARTBEAT_STALE_MIN', 20),
    overdueGraceMin: intFromEnv('OVERDUE_GRACE_MIN', 10),
    alertCooldownMin: intFromEnv('ALERT_COOLDOWN_MIN', 60),
    webhookUrl: env.ALERT_WEBHOOK_URL || '',
    smtpHost: env.SMTP_HOST || '',
    smtpPort: intFromEnv('SMTP_PORT', 587),
    smtpSecure: boolFromEnv('SMTP_SECURE', false),
    smtpStarttls: starttlsFromEnv('SMTP_STARTTLS', 'opportunistic'),
    smtpTimeoutMs: intFromEnv('SMTP_TIMEOUT_MS', 15000),
    smtpUser: env.SMTP_USER || '',
    smtpPass: env.SMTP_PASS || '',
    smtpFrom: env.SMTP_FROM || '',
    alertEmailTo: env.ALERT_EMAIL_TO || '',
  };
}

module.exports = { loadConfig };
