# Cron Sentinel — Privacy Policy

_Last updated: 2026-11-15. Contact: coacha810@gmail.com_

Cron Sentinel is two components: a WordPress plugin installed on your
own site, and a monitoring service operated by us. This policy covers
both.

## What the plugin sends to the service

On a schedule (every 5 minutes) and when polled, the plugin reports:

- your site URL, WordPress version, and plugin version
- the timestamp of the last successful cron run
- aggregate cron statistics: total scheduled events, how many are
  overdue, the oldest overdue timestamp, the next due timestamp, and
  per-hook overdue counts (hook names only)
- the result of a loopback self-test (whether your site can reach its
  own wp-cron.php, and the HTTP status or error)
- for scheduled ("future") posts whose publish event has been lost:
  the post ID and its scheduled time. **No post titles, content,
  authors, or other post data are sent.**

Requests are authenticated with a per-site shared secret using
HMAC signatures. The secret itself is never transmitted.

## What the service stores

- your site registry entry (URL, shared secret, configuration)
- the most recent status report per site
- alert state (which alerts fired, when) and a rolling event log

We do not collect visitor data from your site, do not track your
site's users, and do not sell or share monitoring data with third
parties. Payment processing for paid tiers is handled by Freemius as
merchant of record; we do not receive or store your card details.

## Data retention and your rights

Monitoring data is retained while your site is registered and is
deleted on request. To ask what we hold about your site, or to have
it deleted, email coacha810@gmail.com.

## Changes

Material changes to this policy will be noted here with a new date.
