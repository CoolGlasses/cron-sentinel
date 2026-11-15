=== Cron Sentinel ===
Contributors: coolglasses
Tags: cron, wp-cron, missed schedule, monitoring, scheduled posts
Requires at least: 5.8
Tested up to: 6.7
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

== Installation ==

1. Upload the `cron-sentinel` folder to `/wp-content/plugins/`.
2. Activate the plugin.
3. Go to Settings → Cron Sentinel, copy the shared secret into your sentinel's site registry, and set the sentinel base URL.

== Changelog ==

= 0.1.0 =
* Initial release: cron health reporting, loopback self-test, orphaned-post detection, signed rescue (run due cron, re-queue post).
