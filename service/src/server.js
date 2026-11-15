'use strict';
/*
 * HTTP surface of the sentinel:
 *   POST /api/heartbeat          plugin -> service, HMAC-signed
 *   GET  /                       dashboard (admin token), server-rendered
 *   POST /api/sites              register a site (admin)
 *   POST /api/sites/:id/rescue   sign + forward a rescue instruction (admin)
 *   GET  /healthz                liveness
 * Admin auth: "Authorization: Bearer <ADMIN_TOKEN>" or x-admin-token header.
 */
const http = require('http');
const { verify, payloadFor } = require('./hmac');

function siteIdFromUrl(url) {
  return String(url).replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function healthOf(site, nowMs, config) {
  const staleMs = config.heartbeatStaleMin * 60_000;
  if (site.lastPollOk === false && nowMs - (site.lastOkAtMs || site.createdAtMs || nowMs) >= staleMs) return 'unreachable';
  if (site.lastStatus && site.lastStatus.cron && site.lastStatus.cron.overdue_events > 0) return 'overdue';
  if (site.lastStatus && site.lastStatus.loopback && site.lastStatus.loopback.ok === false) return 'loopback-broken';
  if (nowMs - (site.lastHeartbeatAtMs || site.createdAtMs || nowMs) > staleMs) return 'heartbeat-stale';
  return 'ok';
}

function renderDashboard(store, config, nowMs) {
  const sites = store.listSites();
  const rows = sites.map((site) => {
    const health = healthOf(site, nowMs, config);
    const overdue = site.lastStatus && site.lastStatus.cron ? site.lastStatus.cron.overdue_events : '–';
    const lastHb = site.lastHeartbeatAtMs ? new Date(site.lastHeartbeatAtMs).toISOString() : 'never';
    return `<tr><td>${escapeHtml(site.id)}</td><td>${escapeHtml(site.url)}</td><td>${escapeHtml(health)}</td><td>${escapeHtml(overdue)}</td><td>${escapeHtml(lastHb)}</td><td>${escapeHtml(site.lastError || '')}</td></tr>`;
  }).join('\n');
  const events = store.recentEvents(50).map((e) =>
    `<li>${escapeHtml(new Date(e.atMs).toISOString())} · ${escapeHtml(e.siteId)} · ${escapeHtml(e.kind)} · ${escapeHtml(e.detail)}</li>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cron Sentinel</title></head><body>
<h1>Cron Sentinel</h1>
<p>${sites.length} site(s) watched. Generated ${escapeHtml(new Date(nowMs).toISOString())}.</p>
<table border="1" cellspacing="0" cellpadding="6"><thead><tr><th>Site</th><th>URL</th><th>Health</th><th>Overdue events</th><th>Last heartbeat</th><th>Last error</th></tr></thead>
<tbody>${rows}</tbody></table>
<h2>Recent events</h2><ul>${events}</ul>
</body></html>`;
}

function createServer({ store, client, config, nowFn = () => Date.now() }) {
  const isAdmin = (req) => {
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    return bearer === config.adminToken || req.headers['x-admin-token'] === config.adminToken;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return send(200, { ok: true, service: 'cron-sentinel' });
      }

      if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
        const raw = await readBody(req);
        let payload;
        try { payload = JSON.parse(raw); } catch (_) { return send(400, { error: 'invalid json' }); }
        const site = store.listSites().find((s) => s.url.replace(/\/$/, '') === String(payload.site_url || '').replace(/\/$/, ''));
        if (!site) return send(404, { error: 'unknown site' });
        const verdict = verify(site.secret, req.headers['x-cs-timestamp'], req.headers['x-cs-signature'], payloadFor('POST', url.pathname, raw), nowFn());
        if (!verdict.ok) return send(401, { error: `signature: ${verdict.reason}` });
        const nowMs = nowFn();
        const patch = {
          lastHeartbeatAtMs: nowMs,
          lastOkAtMs: nowMs,
          lastStatus: payload,
        };
        const overdue = payload.cron ? (payload.cron.overdue_events || 0) : 0;
        patch.overdueSinceMs = overdue > 0 ? (site.overdueSinceMs || nowMs) : 0;
        if (payload.last_cron_run_at) patch.lastCronRunAtMs = payload.last_cron_run_at * 1000;
        store.updateSite(site.id, patch);
        store.appendEvent({ atMs: nowMs, siteId: site.id, kind: 'heartbeat', detail: `overdue=${overdue}` });
        return send(200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/') {
        if (!isAdmin(req)) return send(401, 'admin token required', 'text/plain');
        return send(200, renderDashboard(store, config, nowFn()), 'text/html');
      }

      if (req.method === 'POST' && url.pathname === '/api/sites') {
        if (!isAdmin(req)) return send(401, { error: 'admin token required' });
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw); } catch (_) { return send(400, { error: 'invalid json' }); }
        if (!body.url || !body.secret) return send(400, { error: 'url and secret required' });
        const site = {
          id: body.id || siteIdFromUrl(body.url),
          url: String(body.url).replace(/\/$/, ''),
          secret: String(body.secret),
          cadenceSec: body.cadenceSec || config.pollIntervalSec,
          createdAtMs: nowFn(),
          lastHeartbeatAtMs: 0,
          lastOkAtMs: 0,
          lastPollOk: null,
          lastStatus: null,
          overdueSinceMs: 0,
        };
        store.upsertSite(site);
        store.appendEvent({ atMs: nowFn(), siteId: site.id, kind: 'site-registered', detail: site.url });
        return send(201, { ok: true, site });
      }

      const rescueMatch = url.pathname.match(/^\/api\/sites\/([^/]+)\/rescue$/);
      if (req.method === 'POST' && rescueMatch) {
        if (!isAdmin(req)) return send(401, { error: 'admin token required' });
        const site = store.getSite(decodeURIComponent(rescueMatch[1]));
        if (!site) return send(404, { error: 'unknown site' });
        const raw = await readBody(req);
        let instruction;
        try { instruction = JSON.parse(raw); } catch (_) { return send(400, { error: 'invalid json' }); }
        if (!['run_due_cron', 'requeue_post'].includes(instruction.action)) {
          return send(400, { error: 'action must be run_due_cron or requeue_post' });
        }
        const result = await client.sendRescue(site, instruction);
        store.appendEvent({
          atMs: nowFn(), siteId: site.id, kind: 'rescue',
          detail: `${instruction.action}${instruction.post_id ? ` post=${instruction.post_id}` : ''} -> ${result.ok ? 'ok' : `failed (${result.error || result.status})`}`,
        });
        return send(result.ok ? 200 : 502, { ok: result.ok, plugin: result.data || null, error: result.error || null });
      }

      return send(404, { error: 'not found' });
    } catch (err) {
      return send(500, { error: err.message });
    }
  });

  return server;
}

module.exports = { createServer, siteIdFromUrl, healthOf, renderDashboard, escapeHtml };
