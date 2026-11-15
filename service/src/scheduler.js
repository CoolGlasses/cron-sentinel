'use strict';
/*
 * Per-site scheduler. One tick for a site:
 *   1. Poll the plugin's signed /status route.
 *   2. Ping wp-cron.php (fires due events on healthy sites).
 *   3. Fold the result into the site record (overdue tracking,
 *      last-ok bookkeeping).
 *   4. Evaluate the alert rules; dispatch through the cooldown planner.
 * Clock, client and notifiers are injected — tests drive tickSite()
 * directly with a fake clock and a scripted fetch.
 */
const { evaluateSite, planAlertActions } = require('./rules');
const { dispatchAlerts } = require('./notifiers');

class Scheduler {
  constructor({ store, client, notifiers, config, nowFn = () => Date.now(), log = () => {} }) {
    this.store = store;
    this.client = client;
    this.notifiers = notifiers;
    this.config = config;
    this.now = nowFn;
    this.log = log;
    this.timer = null;
  }

  async tickSite(siteId) {
    const site = this.store.getSite(siteId);
    if (!site) return null;
    const nowMs = this.now();

    const poll = await this.client.getStatus(site);
    const ping = await this.client.pingCron(site);

    const patch = { lastPollAtMs: nowMs, lastPollOk: poll.ok, lastPing: ping };
    if (poll.ok) {
      patch.lastOkAtMs = nowMs;
      patch.lastStatus = poll.status;
      patch.lastError = null;
      const overdue = poll.status && poll.status.cron ? (poll.status.cron.overdue_events || 0) : 0;
      if (overdue > 0) {
        patch.overdueSinceMs = site.overdueSinceMs || nowMs;
      } else {
        patch.overdueSinceMs = 0;
      }
      if (poll.status && poll.status.last_cron_run_at) {
        patch.lastCronRunAtMs = poll.status.last_cron_run_at * 1000;
      }
    } else {
      patch.lastError = poll.error;
    }
    const updated = this.store.updateSite(siteId, patch) || { ...site, ...patch };

    const firing = evaluateSite(updated, nowMs, this.config);
    const states = {};
    for (const alert of firing) {
      const s = this.store.getAlertState(alert.key);
      if (s) states[alert.key] = s;
    }
    // Resolutions are computed against ALL stored states for this site.
    const allStates = {};
    for (const s of Object.values(this.store.data.alerts || {})) {
      if (s.siteId === siteId) allStates[`${s.siteId}:${s.rule}`] = s;
    }
    const { toSend, toResolve } = planAlertActions(firing, { ...allStates, ...states }, nowMs, this.config.alertCooldownMin);

    let dispatchResults = [];
    if (toSend.length) {
      dispatchResults = await dispatchAlerts(this.notifiers, toSend);
      for (const alert of toSend) {
        const prev = this.store.getAlertState(alert.key);
        this.store.setAlertState(alert.key, {
          siteId,
          rule: alert.rule,
          lastSentAtMs: nowMs,
          activeSinceMs: prev ? prev.activeSinceMs : nowMs,
        });
        this.store.appendEvent({ atMs: nowMs, siteId, kind: 'alert', detail: `${alert.rule}: ${alert.message}` });
      }
    }
    for (const key of toResolve) {
      this.store.clearAlertState(key);
      this.store.appendEvent({ atMs: nowMs, siteId, kind: 'alert-resolved', detail: key });
    }

    return { site: updated, poll, ping, firing, sent: toSend, resolved: toResolve, dispatchResults };
  }

  async tickAll() {
    const results = [];
    for (const site of this.store.listSites()) {
      results.push(await this.tickSite(site.id));
    }
    return results;
  }

  start() {
    if (this.timer) return;
    const intervalMs = this.config.pollIntervalSec * 1000;
    this.timer = setInterval(() => {
      this.tickAll().catch((err) => this.log(`scheduler tick failed: ${err.message}`));
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { Scheduler };
