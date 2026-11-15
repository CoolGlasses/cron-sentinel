<?php
/**
 * Plugin Name:       Cron Sentinel
 * Plugin URI:        https://github.com/CoolGlasses/cron-sentinel
 * Description:       Reports WP-Cron health (last run, overdue events, loopback status) to an off-site Cron Sentinel service, so missed schedules are caught even when this site — or its loopback — is the thing that is broken. Optionally accepts signed rescue instructions from the sentinel.
 * Version:           0.1.0
 * Author:            CoolGlasses
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       cron-sentinel
 * Requires at least: 5.8
 * Requires PHP:      7.4
 */

if (!defined('ABSPATH')) {
    exit;
}

define('CS_VERSION', '0.1.0');
define('CS_OPTION_SECRET', 'cs_secret');
define('CS_OPTION_SENTINEL_URL', 'cs_sentinel_url');
define('CS_OPTION_ENABLE_RESCUE', 'cs_enable_rescue');
define('CS_OPTION_LAST_RUN', 'cs_last_cron_run');
define('CS_OPTION_LOOPBACK', 'cs_loopback_result');
define('CS_TICK_HOOK', 'cron_sentinel_tick');
define('CS_SIGN_TOLERANCE', 300); // seconds of clock skew accepted on signed requests

/* ---------------------------------------------------------------------
 * Scheduling: our own 5-minute tick proves cron itself is alive, and
 * carries the outbound heartbeat to the sentinel.
 * ------------------------------------------------------------------- */

add_filter('cron_schedules', function ($schedules) {
    if (!isset($schedules['cs_every_5_minutes'])) {
        $schedules['cs_every_5_minutes'] = array(
            'interval' => 300,
            'display'  => __('Every 5 minutes (Cron Sentinel)', 'cron-sentinel'),
        );
    }
    return $schedules;
});

register_activation_hook(__FILE__, function () {
    if (!wp_next_scheduled(CS_TICK_HOOK)) {
        wp_schedule_event(time(), 'cs_every_5_minutes', CS_TICK_HOOK);
    }
    if (!get_option(CS_OPTION_SECRET)) {
        update_option(CS_OPTION_SECRET, wp_generate_password(48, false));
    }
});

register_deactivation_hook(__FILE__, function () {
    $ts = wp_next_scheduled(CS_TICK_HOOK);
    if ($ts) {
        wp_unschedule_event($ts, CS_TICK_HOOK);
    }
});

add_action(CS_TICK_HOOK, function () {
    update_option(CS_OPTION_LAST_RUN, time());
    cs_send_heartbeat();
});

/* Any cron event running at all is also evidence of life: piggyback on
 * the core 'cron' option write is fragile, so the tick above is the
 * primary signal; this action fires when our tick is spawned via
 * spawn_cron() during a rescue, keeping the timestamp fresh. */

/* ---------------------------------------------------------------------
 * Status payload — the single source of truth for both the REST status
 * route and the outbound heartbeat.
 * ------------------------------------------------------------------- */

function cs_cron_summary() {
    $now        = time();
    $cron       = _get_cron_array();
    $total      = 0;
    $overdue    = 0;
    $overdueSince = null;
    $nextDue    = null;
    $overdueHooks = array();

    if (is_array($cron)) {
        foreach ($cron as $timestamp => $hooks) {
            foreach ((array) $hooks as $hook => $events) {
                $count = count((array) $events);
                $total += $count;
                if ($timestamp < $now) {
                    $overdue += $count;
                    if ($overdueSince === null || $timestamp < $overdueSince) {
                        $overdueSince = $timestamp;
                    }
                    $overdueHooks[$hook] = isset($overdueHooks[$hook]) ? $overdueHooks[$hook] + $count : $count;
                } elseif ($nextDue === null || $timestamp < $nextDue) {
                    $nextDue = $timestamp;
                }
            }
        }
    }

    return array(
        'total_events'   => $total,
        'overdue_events' => $overdue,
        'overdue_since'  => $overdueSince,
        'next_due_at'    => $nextDue,
        'overdue_hooks'  => $overdueHooks,
    );
}

function cs_loopback_status($force = false) {
    $cached = get_option(CS_OPTION_LOOPBACK);
    if (!$force && is_array($cached) && isset($cached['checked_at']) && (time() - (int) $cached['checked_at']) < 600) {
        return $cached;
    }
    // Same shape as core's Site Health loopback test: a blocking POST to
    // our own wp-cron.php. If loopback is broken, spawn_cron() can never
    // fire cron on low-traffic sites — that is the failure we exist for.
    $response = wp_remote_post(site_url('wp-cron.php'), array(
        'timeout'  => 10,
        'blocking' => true,
        'body'     => array(),
    ));
    if (is_wp_error($response)) {
        $result = array('ok' => false, 'checked_at' => time(), 'detail' => $response->get_error_message());
    } else {
        $code   = (int) wp_remote_retrieve_response_code($response);
        $result = array(
            'ok'         => ($code >= 200 && $code < 300),
            'checked_at' => time(),
            'detail'     => 'HTTP ' . $code,
        );
    }
    update_option(CS_OPTION_LOOPBACK, $result);
    return $result;
}

function cs_orphaned_future_posts() {
    // A 'future' post whose publish_future_post event has vanished from
    // the cron array will NEVER publish on its own. Detect by scanning
    // the cron array directly (argument shape has varied across WP
    // versions, so match any arg value equal to the post ID).
    $cron  = _get_cron_array();
    $found = array();
    if (is_array($cron)) {
        foreach ($cron as $hooks) {
            foreach ((array) $hooks as $hook => $events) {
                if ($hook !== 'publish_future_post') {
                    continue;
                }
                foreach ((array) $events as $event) {
                    $args = isset($event['args']) ? (array) $event['args'] : array();
                    foreach ($args as $arg) {
                        if (is_numeric($arg)) {
                            $found[(int) $arg] = true;
                        }
                    }
                }
            }
        }
    }

    $orphans = array();
    $posts = get_posts(array(
        'post_status'    => 'future',
        'post_type'      => 'any',
        'posts_per_page' => 100,
        'orderby'        => 'date',
        'order'          => 'ASC',
    ));
    foreach ($posts as $post) {
        if (!isset($found[(int) $post->ID])) {
            $orphans[] = array(
                'id'            => (int) $post->ID,
                'scheduled_for' => strtotime($post->post_date_gmt . ' GMT'),
            );
        }
    }
    return $orphans;
}

function cs_status_payload() {
    global $wp_version;
    return array(
        'site_url'             => site_url(),
        'wp_version'           => $wp_version,
        'plugin_version'       => CS_VERSION,
        'sent_at'              => gmdate('c', time()),
        'last_cron_run_at'     => (int) get_option(CS_OPTION_LAST_RUN, 0),
        'cron'                 => cs_cron_summary(),
        'loopback'             => cs_loopback_status(),
        'orphaned_future_posts' => cs_orphaned_future_posts(),
        'rescue_enabled'       => (bool) get_option(CS_OPTION_ENABLE_RESCUE, false),
    );
}

/* ---------------------------------------------------------------------
 * Signing: HMAC-SHA256 over "<timestamp>.<payload>".
 *  - Requests WITH a body: payload is the raw request body.
 *  - GET requests: payload is "GET.<request path>".
 * Headers: X-CS-Timestamp, X-CS-Signature.
 * ------------------------------------------------------------------- */

function cs_sign($secret, $timestamp, $payload) {
    return hash_hmac('sha256', $timestamp . '.' . $payload, $secret);
}

function cs_verify_request($request) {
    $secret = (string) get_option(CS_OPTION_SECRET, '');
    if ($secret === '') {
        return new WP_Error('cs_no_secret', 'Cron Sentinel secret is not configured.', array('status' => 500));
    }
    $timestamp = $request->get_header('x-cs-timestamp');
    $signature = $request->get_header('x-cs-signature');
    if (!$timestamp || !$signature) {
        return new WP_Error('cs_missing_signature', 'Missing signing headers.', array('status' => 401));
    }
    if (abs(time() - (int) $timestamp) > CS_SIGN_TOLERANCE) {
        return new WP_Error('cs_stale_timestamp', 'Signature timestamp outside tolerance.', array('status' => 401));
    }
    $body = $request->get_body();
    if ($body === '' || $body === null) {
        $payload = strtoupper($request->get_method()) . '.' . '/' . $request->get_route();
    } else {
        $payload = $body;
    }
    $expected = cs_sign($secret, $timestamp, $payload);
    if (!hash_equals($expected, strtolower($signature))) {
        return new WP_Error('cs_bad_signature', 'Signature verification failed.', array('status' => 401));
    }
    return true;
}

/* ---------------------------------------------------------------------
 * REST routes
 * ------------------------------------------------------------------- */

add_action('rest_api_init', function () {
    register_rest_route('cron-sentinel/v1', '/status', array(
        'methods'             => 'GET',
        'callback'            => function () {
            return rest_ensure_response(cs_status_payload());
        },
        'permission_callback' => 'cs_verify_request',
    ));

    // POST /heartbeat: forces an immediate outbound heartbeat to the
    // configured sentinel and returns the payload that was sent.
    register_rest_route('cron-sentinel/v1', '/heartbeat', array(
        'methods'             => 'POST',
        'callback'            => function () {
            $payload = cs_status_payload();
            $sent    = cs_send_heartbeat($payload);
            return rest_ensure_response(array(
                'payload'        => $payload,
                'heartbeat_sent' => $sent,
            ));
        },
        'permission_callback' => 'cs_verify_request',
    ));

    register_rest_route('cron-sentinel/v1', '/rescue', array(
        'methods'             => 'POST',
        'callback'            => 'cs_handle_rescue',
        'permission_callback' => 'cs_verify_request',
    ));
});

/* ---------------------------------------------------------------------
 * Outbound heartbeat: plugin -> sentinel service.
 * ------------------------------------------------------------------- */

function cs_send_heartbeat($payload = null) {
    $sentinel = (string) get_option(CS_OPTION_SENTINEL_URL, '');
    $secret   = (string) get_option(CS_OPTION_SECRET, '');
    if ($sentinel === '' || $secret === '') {
        return false;
    }
    if ($payload === null) {
        $payload = cs_status_payload();
    }
    $body      = wp_json_encode($payload);
    $timestamp = (string) time();
    $response  = wp_remote_post(trailingslashit($sentinel) . 'api/heartbeat', array(
        'timeout' => 10,
        'headers' => array(
            'Content-Type'      => 'application/json',
            'X-CS-Timestamp'    => $timestamp,
            'X-CS-Signature'    => cs_sign($secret, $timestamp, $body),
        ),
        'body'    => $body,
    ));
    return !is_wp_error($response) && (int) wp_remote_retrieve_response_code($response) >= 200
        && (int) wp_remote_retrieve_response_code($response) < 300;
}

/* ---------------------------------------------------------------------
 * Rescue — deliberately conservative. Two actions only:
 *  - run_due_cron:  fire spawn_cron() so due events execute via the
 *                   normal loopback path; report what we know.
 *  - requeue_post:  recreate the publish_future_post event for one
 *                   named 'future' post (owner-confirmed by design —
 *                   the sentinel only sends this after a human clicks).
 * Both require the "enable rescue" setting.
 * ------------------------------------------------------------------- */

function cs_handle_rescue($request) {
    if (!get_option(CS_OPTION_ENABLE_RESCUE, false)) {
        return new WP_Error('cs_rescue_disabled', 'Rescue is disabled in Cron Sentinel settings.', array('status' => 403));
    }
    $params = $request->get_json_params();
    $action = isset($params['action']) ? $params['action'] : '';

    if ($action === 'run_due_cron') {
        $before  = (int) get_option(CS_OPTION_LAST_RUN, 0);
        $spawned = spawn_cron();
        return rest_ensure_response(array(
            'action'           => 'run_due_cron',
            'spawn_triggered'  => (bool) $spawned,
            'last_cron_run_at' => $before,
            'note'             => 'Loopback cron spawn triggered; due events run on the wp-cron.php request it fires. Poll /status to confirm.',
        ));
    }

    if ($action === 'requeue_post') {
        $postId = isset($params['post_id']) ? (int) $params['post_id'] : 0;
        $post   = $postId ? get_post($postId) : null;
        if (!$post || $post->post_status !== 'future') {
            return new WP_Error('cs_post_not_future', 'Post not found or not in future status.', array('status' => 404));
        }
        // Remove any existing publish_future_post events for this post.
        $cron = _get_cron_array();
        if (is_array($cron)) {
            foreach ($cron as $timestamp => $hooks) {
                if (!isset($hooks['publish_future_post'])) {
                    continue;
                }
                foreach ((array) $hooks['publish_future_post'] as $key => $event) {
                    $args = isset($event['args']) ? (array) $event['args'] : array();
                    foreach ($args as $arg) {
                        if (is_numeric($arg) && (int) $arg === $postId) {
                            wp_unschedule_event($timestamp, 'publish_future_post', $args, true);
                        }
                    }
                }
            }
        }
        $when = strtotime($post->post_date_gmt . ' GMT');
        if ($when === false || $when < time()) {
            $when = time() + 60; // overdue orphan: publish in a minute, not never
        }
        $ok = wp_schedule_single_event($when, 'publish_future_post', array($postId), true);
        if ($ok instanceof WP_Error) {
            return $ok;
        }
        return rest_ensure_response(array(
            'action'        => 'requeue_post',
            'post_id'       => $postId,
            'scheduled_for' => $when,
        ));
    }

    return new WP_Error('cs_unknown_action', 'Unknown rescue action.', array('status' => 400));
}

/* ---------------------------------------------------------------------
 * Settings screen
 * ------------------------------------------------------------------- */

add_action('admin_menu', function () {
    add_options_page(
        __('Cron Sentinel', 'cron-sentinel'),
        __('Cron Sentinel', 'cron-sentinel'),
        'manage_options',
        'cron-sentinel',
        'cs_render_settings'
    );
});

add_action('admin_init', function () {
    register_setting('cron_sentinel', CS_OPTION_SECRET, array('sanitize_callback' => 'sanitize_text_field'));
    register_setting('cron_sentinel', CS_OPTION_SENTINEL_URL, array('sanitize_callback' => 'esc_url_raw'));
    register_setting('cron_sentinel', CS_OPTION_ENABLE_RESCUE, array('sanitize_callback' => function ($v) {
        return $v ? 1 : 0;
    }));
});

function cs_render_settings() {
    if (!current_user_can('manage_options')) {
        return;
    }
    ?>
    <div class="wrap">
        <h1><?php esc_html_e('Cron Sentinel', 'cron-sentinel'); ?></h1>
        <p><?php esc_html_e('Cron Sentinel watches this site\u2019s cron from outside the site, so a missed schedule is caught even when this site itself is the problem. Paste the same secret into your sentinel service\u2019s site registry.', 'cron-sentinel'); ?></p>
        <form method="post" action="options.php">
            <?php settings_fields('cron_sentinel'); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="cs_secret"><?php esc_html_e('Shared secret', 'cron-sentinel'); ?></label></th>
                    <td>
                        <input type="text" id="cs_secret" name="<?php echo esc_attr(CS_OPTION_SECRET); ?>" class="regular-text" value="<?php echo esc_attr(get_option(CS_OPTION_SECRET, '')); ?>" autocomplete="off" />
                        <p class="description"><?php esc_html_e('Used to HMAC-sign heartbeats and to verify signed requests from your sentinel. Keep it private.', 'cron-sentinel'); ?></p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="cs_sentinel_url"><?php esc_html_e('Sentinel base URL', 'cron-sentinel'); ?></label></th>
                    <td>
                        <input type="url" id="cs_sentinel_url" name="<?php echo esc_attr(CS_OPTION_SENTINEL_URL); ?>" class="regular-text" placeholder="https://sentinel.example.com" value="<?php echo esc_attr(get_option(CS_OPTION_SENTINEL_URL, '')); ?>" />
                        <p class="description"><?php esc_html_e('The plugin POSTs signed heartbeats to {base}/api/heartbeat every 5 minutes.', 'cron-sentinel'); ?></p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><?php esc_html_e('Enable rescue', 'cron-sentinel'); ?></th>
                    <td>
                        <label>
                            <input type="checkbox" name="<?php echo esc_attr(CS_OPTION_ENABLE_RESCUE); ?>" value="1" <?php checked(get_option(CS_OPTION_ENABLE_RESCUE, false)); ?> />
                            <?php esc_html_e('Allow the sentinel (signed requests only) to trigger due cron runs and re-queue orphaned scheduled posts.', 'cron-sentinel'); ?>
                        </label>
                    </td>
                </tr>
            </table>
            <?php submit_button(); ?>
        </form>
    </div>
    <?php
}
