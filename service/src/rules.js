'use strict';
/*
 * Alert-rule engine — pure functions over a site record + clock, so the
 * boundary conditions are unit-testable without any I/O.
 *
 * Site record fields the engine reads:
 *   id, url
 *   createdAtMs
 *   lastHeartbeatAtMs   last accepted plugin heartbeat (0 if never)
 *   lastOkAtMs          last successful contact of any kind (0 if never)
 *   lastPollOk          boolean|null — result of the most recent poll
 *   lastStatus          latest status payload (heartbeat or poll), or null
 *   overdueSinceMs      first observed moment overdue_events > 0 (0 if none)
 *
 * Rules (thresholds from config):
 *   heartbeat-stale   now - lastHeartbeatAt >  heartbeatStaleMin   (strict >)
 *   overdue-events    overdue_events > 0 sustained >= overdueGraceMin
 *   loopback-broken   lastStatus.loopback.ok === false
 *   site-unreachable  last poll failed AND now - lastOkAt >= heartbeatStaleMin
 */

function evaluateSite(site, nowMs, config) {
  const alerts = [];
  const staleMs = config.heartbeatStaleMin * 60_000;
  const graceMs = config.overdueGraceMin * 60_000;
  const lastHeartbeat = site.lastHeartbeatAtMs || site.createdAtMs || nowMs;

  if (nowMs - lastHeartbeat > staleMs) {
    alerts.push({
      rule: 'heartbeat-stale',
      severity: 'critical',
      message: `No heartbeat from ${site.url} for ${Math.floor((nowMs - lastHeartbeat) / 60_000)} minutes (threshold ${config.heartbeatStaleMin}). The plugin may be dead, or the site is down.`,
    });
  }

  const overdueCount = site.lastStatus && site.lastStatus.cron ? (site.lastStatus.cron.overdue_events || 0) : 0;
  if (overdueCount > 0 && site.overdueSinceMs && nowMs - site.overdueSinceMs >= graceMs) {
    alerts.push({
      rule: 'overdue-events',
      severity: 'warning',
      message: `${site.url} has ${overdueCount} overdue cron event(s), first seen overdue ${Math.floor((nowMs - site.overdueSinceMs) / 60_000)} minutes ago. Scheduled work is silently not running.`,
    });
  }

  if (site.lastStatus && site.lastStatus.loopback && site.lastStatus.loopback.ok === false) {
    alerts.push({
      rule: 'loopback-broken',
      severity: 'warning',
      message: `${site.url} failed its loopback self-test (${site.lastStatus.loopback.detail || 'no detail'}). spawn_cron() cannot fire cron on this site.`,
    });
  }

  const lastOk = site.lastOkAtMs || site.createdAtMs || nowMs;
  if (site.lastPollOk === false && nowMs - lastOk >= staleMs) {
    alerts.push({
      rule: 'site-unreachable',
      severity: 'critical',
      message: `${site.url} is unreachable from the sentinel and has been for ${Math.floor((nowMs - lastOk) / 60_000)} minutes.`,
    });
  }

  return alerts.map((a) => ({ ...a, siteId: site.id, key: `${site.id}:${a.rule}` }));
}

/*
 * De-dup / cooldown planning — pure. Given the currently-firing alerts
 * and the stored alert state, decide what to send now and what has
 * resolved. An alert sends when it has no state (new) or its last send
 * is older than the cooldown; state for alerts no longer firing is
 * reported as resolved (caller clears it).
 */
function planAlertActions(firing, alertStates, nowMs, cooldownMin) {
  const cooldownMs = cooldownMin * 60_000;
  const firingKeys = new Set(firing.map((a) => a.key));
  const toSend = [];
  for (const alert of firing) {
    const state = alertStates[alert.key];
    if (!state || nowMs - (state.lastSentAtMs || 0) >= cooldownMs) {
      toSend.push(alert);
    }
  }
  const toResolve = Object.keys(alertStates).filter((key) => !firingKeys.has(key));
  return { toSend, toResolve };
}

module.exports = { evaluateSite, planAlertActions };
