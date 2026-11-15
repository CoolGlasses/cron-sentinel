# Listing copy — Cron Sentinel (DRAFT)

## wordpress.org plugin directory (free plugin)

- **Name:** Cron Sentinel
- **Short description (150 chars):** "An off-site watcher for WP-Cron. Catches missed schedules and broken loopbacks from outside your site — where in-site plugins can't see."
- **Tags:** cron, wp-cron, missed schedule, monitoring, scheduled posts

### Description (long)

WP-Cron only runs when someone loads a page. When nobody visits, your
scheduled post doesn't publish, your WooCommerce emails don't send,
your backup doesn't run — and WordPress tells you nothing. The fix-it
plugins all live inside your site, so when the failure is the site
itself — a broken loopback, a dead cron queue, a lost
`publish_future_post` event — they can't see it either.

Cron Sentinel pairs this free plugin with an external sentinel that
watches your cron from off the site:

- The plugin reports cron health every 5 minutes over an HMAC-signed
  channel: last successful run, overdue event counts, loopback status.
- It detects **orphaned scheduled posts** — future posts whose publish
  event has vanished from the cron array and would never publish.
- If heartbeats stop, the sentinel alerts you from outside — the
  silence is the signal.
- Optional, owner-enabled rescue: the sentinel can trigger due cron
  runs, and re-queue an orphaned post, via signed requests only.

The plugin is free. The sentinel's watching, alerting and multi-site
dashboard are the paid service (see Pricing); the plugin works as a
self-hosted sensor with your own sentinel instance too.

### FAQ draft

**Does this replace WP-Cron plugins like WP Crontrol?** No — those
manage cron inside the site. Cron Sentinel watches from outside, for
the failures in-site tools structurally can't observe.

**What data leaves my site?** Cron statistics, loopback status, WP
version, and the IDs/schedule times of orphaned future posts. No post
content. See the privacy policy.

**What is "rescue"?** Off by default. When enabled, your sentinel may
send signed instructions to fire due cron events or re-schedule one
named orphaned post. Nothing else can be invoked.

## Paid tiers (via Freemius, merchant of record)

- **Per-site: $9/mo** per site.
- **Agency: $29/mo** for up to 25 sites.

Plan description: "Off-site cron watching with outside alerts and
signed rescue for missed WordPress schedules."
Feature bullets:
- Off-site heartbeat + polling — alerts even when the site is down or its loopback is broken
- Overdue-event and orphaned-post detection, with owner-confirmed rescue
- Multi-site dashboard with per-site health and alert history (agency tier)
- Webhook alerts today, email alerts on the roadmap

## Distribution notes

- Free plugin lists on wordpress.org (free plugins only — the
  directory's standing rule); the paid tier is sold and delivered via
  Freemius, which is merchant of record (checkout, tax/VAT, licence
  keys, update delivery).
- Freemius SDK wiring is a later, separate step: the SDK is NOT
  embedded in the wordpress.org build in this repo.
- Support email for all listings: coacha810@gmail.com
