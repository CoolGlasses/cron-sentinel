'use strict';
/*
 * HTTP client for talking TO the WordPress plugin. fetch and clock are
 * injectable so scheduler tests run with no network.
 */
const { buildHeaders } = require('./hmac');

const STATUS_PATH = '/wp-json/cron-sentinel/v1/status';
const RESCUE_PATH = '/wp-json/cron-sentinel/v1/rescue';

class PluginClient {
  constructor(fetchImpl = globalThis.fetch, nowFn = () => Date.now()) {
    this.fetch = fetchImpl;
    this.now = nowFn;
  }

  async getStatus(site) {
    const url = site.url.replace(/\/$/, '') + STATUS_PATH;
    try {
      const res = await this.fetch(url, {
        method: 'GET',
        headers: buildHeaders(site.secret, 'GET', STATUS_PATH, '', this.now()),
      });
      if (!res.ok) return { ok: false, error: `status HTTP ${res.status}` };
      return { ok: true, status: await res.json() };
    } catch (err) {
      return { ok: false, error: `status error: ${err.message}` };
    }
  }

  // Fire-and-report ping of wp-cron.php: makes due events run NOW on
  // healthy-loopback sites even between visitor hits.
  async pingCron(site) {
    const url = `${site.url.replace(/\/$/, '')}/wp-cron.php?doing_wp_cron`;
    try {
      const res = await this.fetch(url, { method: 'GET' });
      return { ok: res.ok, detail: `wp-cron ping HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: `wp-cron ping error: ${err.message}` };
    }
  }

  async sendRescue(site, instruction) {
    const url = site.url.replace(/\/$/, '') + RESCUE_PATH;
    const body = JSON.stringify(instruction);
    try {
      const res = await this.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...buildHeaders(site.secret, 'POST', RESCUE_PATH, body, this.now()),
        },
        body,
      });
      let data = null;
      try { data = await res.json(); } catch (_) { /* non-JSON body */ }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, error: `rescue error: ${err.message}` };
    }
  }
}

module.exports = { PluginClient, STATUS_PATH, RESCUE_PATH };
