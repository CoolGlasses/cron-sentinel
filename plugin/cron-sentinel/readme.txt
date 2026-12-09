=== Cron Sentinel ===
Contributors: coacha810, coolglasses
Tags: cron, wp-cron, missed schedule, monitoring, scheduled posts
Requires at least: 5.8
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 0.1.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

An off-site watcher for WP-Cron: catches missed schedules and broken loopbacks from outside your site, where in-site plugins can't see.

== Description ==

WP-Cron only runs when someone loads a page. When nobody visits, scheduled posts don't publish, WooCommerce emails don't send, backups don't run — and WordPress tells you nothing. The fix-it plugins live inside your site, so when the failure is the site itself (a broken loopback, a dead cron queue, a lost publish event), they can't see it either.

This plugin is the sensor for the Cron Sentinel service, which watches your cron from off the site:

* Reports cron health every 5 minutes over an HMAC-signed channel: last successful run, overdue event counts, loopback status.
* Detects orphaned scheduled posts — future posts whose publish event has vanished and would never publish.
* If the heartbeats stop, the sentinel alerts you from outside. The silence is the signal.
* Optional, owner-enabled rescue: the sentinel can trigger due cron runs and re-queue an orphaned post, via signed requests only.

The plugin is free. Watching, alerting and the multi-site dashboard are the paid sentinel service; the plugin also works with your own self-hosted sentinel instance.

== Frequently Asked Questions ==

= Does this replace WP-Cron plugins like WP Crontrol? =
No — those manage cron inside the site. Cron Sentinel watches from outside, for the failures in-site tools structurally can't observe.

= What data leaves my site? =
Cron statistics (total/overdue event counts, per-hook overdue counts, oldest and next due timestamps), loopback self-test status, site URL, WordPress and plugin version, and the IDs and schedule times of orphaned future posts. No post titles, content, or visitor data. See the privacy policy linked from the plugin's project page.

= Which external service does the plugin talk to? =
Only the sentinel base URL you enter yourself in Settings → Cron Sentinel — the paid Cron Sentinel service, or your own self-hosted instance. No data is sent anywhere until you configure that URL. Heartbeats are HMAC-signed with a per-site secret generated on activation; the secret itself is never transmitted.

= What is "rescue"? =
Off by default. When you enable it, your sentinel may send signed instructions to fire due cron events or re-schedule one named orphaned post. Nothing else can be invoked.

== Installation ==

1. Upload the `cron-sentinel` folder to `/wp-content/plugins/`.
2. Activate the plugin.
3. Go to Settings → Cron Sentinel, copy the shared secret into your sentinel's site registry, and set the sentinel base URL.

== Changelog ==

= 0.1.0 =
* Initial release: cron health reporting, loopback self-test, orphaned-post detection, signed rescue (run due cron, re-queue post).
