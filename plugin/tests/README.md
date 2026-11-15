# Plugin tests — payload contract and manual checks

There is no PHPUnit harness in v0.1. The plugin is a single file with
no build step; it is verified by:

1. **Syntax:** `php -l plugin/cron-sentinel/cron-sentinel.php`
   (clean under PHP 8.3).
2. **Payload contract:** the status payload built by
   `cs_status_payload()` must match the shapes in
   `fixtures/heartbeat-payloads.json` at the repo root — the same
   fixtures the service's automated tests consume. If the plugin's
   payload shape changes, update the fixtures and the service tests
   together.
3. **Signing contract:** HMAC-SHA256 over `"<unix-seconds>.<payload>"`
   with headers `X-CS-Timestamp` / `X-CS-Signature`; payload is the raw
   body, or `GET.</path>` for bodyless GETs. Known-answer vectors for
   secret `test-secret-123` are asserted in
   `service/test/hmac.test.js`.

## Manual checks (throwaway WP install)

- Activate: a secret is generated; Settings → Cron Sentinel shows it;
  a `cron_sentinel_tick` event exists in the cron array.
- Point the sentinel URL at a running service, register the site with
  the same secret: within 5 minutes the dashboard shows a heartbeat.
- Schedule a post 2 minutes out, delete its `publish_future_post`
  event (WP Crontrol), wait: the post appears in
  `orphaned_future_posts` on GET /wp-json/cron-sentinel/v1/status
  (signed), and a signed `requeue_post` rescue recreates the event.
- Call any route without signing headers: expect 401.
- Disable rescue in settings: signed rescue calls return 403.
