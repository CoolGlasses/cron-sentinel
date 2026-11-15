'use strict';
/*
 * Alert notifiers. All three are implemented:
 *  - webhook: POSTs the alert as JSON.
 *  - email: a minimal SMTP client built only on Node's net/tls
 *    modules (EHLO/HELO, STARTTLS, AUTH PLAIN/LOGIN, dot-stuffing,
 *    per-command timeouts) — see the SMTP section below for scope.
 *  - console: the always-available fallback for development.
 * Every notifier keeps the same interface:
 * send(alert) -> Promise<{sent, detail}>, and SMTP-level failures are
 * reported as { sent:false, detail } rather than thrown.
 */
const net = require('net');
const tls = require('tls');
const os = require('os');

class WebhookNotifier {
  constructor(url, fetchImpl = globalThis.fetch) {
    this.url = url;
    this.fetch = fetchImpl;
    this.name = 'webhook';
  }

  async send(alert) {
    if (!this.url) return { sent: false, detail: 'webhook url not configured' };
    try {
      const res = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'cron-sentinel',
          site: alert.siteId,
          rule: alert.rule,
          severity: alert.severity,
          message: alert.message,
          at: new Date().toISOString(),
        }),
      });
      return { sent: res.ok, detail: `webhook HTTP ${res.status}` };
    } catch (err) {
      return { sent: false, detail: `webhook error: ${err.message}` };
    }
  }
}

/* ------------------------------ SMTP ------------------------------ */
/*
 * Minimal SMTP client (RFC 5321) on raw sockets — no dependencies.
 * Scope: plain connections, implicit TLS (SMTP_SECURE), STARTTLS
 * upgrade (SMTP_STARTTLS = opportunistic | require | off), AUTH PLAIN
 * and AUTH LOGIN, multi-line replies, dot-stuffed DATA, and a timeout
 * on every wait. Deliberately out of scope: OAuth2/XOAUTH2, CRAM-MD5,
 * attachments and HTML bodies (alerts are plain text), message
 * queueing/retries, and relaxed TLS certificate verification.
 */

class SmtpError extends Error {}

function stripHeaderInjection(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function ehloName() {
  const host = String(os.hostname() || '').replace(/[^A-Za-z0-9.-]/g, '');
  return host || 'localhost';
}

// Parse the extension list out of a 250 EHLO reply. The first reply
// line is the server greeting; each later line starts with a keyword.
function parseExtensions(reply) {
  const extensions = new Map();
  for (const line of reply.lines.slice(1)) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length) extensions.set(parts[0].toUpperCase(), parts.slice(1));
  }
  return extensions;
}

// CRLF-normalize and dot-stuff a message for the DATA phase. The
// caller appends the terminating "." line.
function encodeData(text) {
  const normalized = String(text).replace(/\r\n|\r|\n/g, '\r\n');
  const stuffed = normalized
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
  return stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`;
}

function connectSocket({ host, port, secure, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (socket) socket.destroy();
      reject(new SmtpError(`timeout after ${timeoutMs}ms connecting to ${host}:${port}`));
    }, timeoutMs);
    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SmtpError(`connect to ${host}:${port} failed: ${err.message}`));
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(socket);
    };
    if (secure) {
      socket = tls.connect({ host, port, servername: host });
      socket.once('secureConnect', onReady);
    } else {
      socket = net.connect({ host, port });
      socket.once('connect', onReady);
    }
    socket.once('error', onError);
  });
}

/*
 * One SMTP conversation over an attached socket. Reads are line-based
 * with full multi-line reply handling ("250-" continues, "250 " ends).
 * The socket can be swapped once, for the STARTTLS upgrade.
 */
class SmtpSession {
  constructor(timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.buffer = '';
    this.readyLines = [];
    this.waiter = null;
    this.failure = null;
  }

  attach(socket) {
    this.socket = socket;
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        this.readyLines.push(this.buffer.slice(0, idx).replace(/\r$/, ''));
        this.buffer = this.buffer.slice(idx + 1);
      }
      this.pump();
    });
    socket.on('error', (err) => this.fail(new SmtpError(`socket error: ${err.message}`)));
    socket.on('close', () => this.fail(new SmtpError('connection closed by server')));
  }

  // Remove this session's listeners ahead of the STARTTLS upgrade;
  // returns the raw socket to hand to tls.connect. Any plaintext
  // buffered past the 220 reply is discarded, as the protocol expects.
  detach() {
    const socket = this.socket;
    if (!socket) return null;
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
    this.socket = null;
    this.buffer = '';
    this.readyLines = [];
    return socket;
  }

  fail(err) {
    if (this.failure) return;
    this.failure = err;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  pump() {
    if (!this.waiter) return;
    while (this.readyLines.length) {
      const line = this.readyLines.shift();
      const m = /^(\d{3})(?:([ -])(.*))?$/.exec(line);
      if (!m) continue; // stray non-reply text; keep waiting
      this.waiter.collected.push(m[3] || '');
      if (m[2] !== '-') {
        const waiter = this.waiter;
        this.waiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve({ code: Number(m[1]), lines: waiter.collected, text: waiter.collected.join(' ') });
        return;
      }
    }
  }

  readReply() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, collected: [], timer: null };
      waiter.timer = setTimeout(() => {
        if (this.waiter === waiter) this.waiter = null;
        const err = new SmtpError(`timeout after ${this.timeoutMs}ms waiting for server reply`);
        this.failure = err;
        if (this.socket) this.socket.destroy();
        reject(err);
      }, this.timeoutMs);
      this.waiter = waiter;
      this.pump();
    });
  }

  // Send one command line; when `expected` is non-null, a reply code
  // outside the list is an SmtpError naming the step that was refused.
  async command(line, expected, what) {
    this.socket.write(`${line}\r\n`);
    const reply = await this.readReply();
    if (expected && !expected.includes(reply.code)) {
      throw new SmtpError(`${what} refused: ${reply.code} ${reply.text}`.trim());
    }
    return reply;
  }
}

async function ehlo(session) {
  const reply = await session.command(`EHLO ${ehloName()}`, null, 'EHLO');
  if (reply.code === 250) return parseExtensions(reply);
  if (reply.code >= 500 && reply.code < 600) {
    // Pre-ESMTP server: fall back to HELO, no extensions.
    await session.command(`HELO ${ehloName()}`, [250], 'HELO');
    return new Map();
  }
  throw new SmtpError(`EHLO refused: ${reply.code} ${reply.text}`.trim());
}

async function upgradeToTls(session, host, timeoutMs) {
  const raw = session.detach();
  const secureSocket = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new SmtpError(`timeout after ${timeoutMs}ms during STARTTLS upgrade`));
    }, timeoutMs);
    const socket = tls.connect({ socket: raw, servername: host }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SmtpError(`STARTTLS upgrade failed: ${err.message}`));
    });
  });
  session.attach(secureSocket);
}

async function authenticate(session, extensions, config) {
  const user = config.smtpUser;
  const pass = config.smtpPass || '';
  const advertised = extensions.get('AUTH');
  const mechs = advertised ? advertised.map((m) => m.toUpperCase()) : null;
  // No AUTH advertisement: still try PLAIN — some servers accept it
  // unadvertised, and the server's refusal is a clear error either way.
  if (!mechs || mechs.includes('PLAIN')) {
    const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
    await session.command(`AUTH PLAIN ${token}`, [235], 'AUTH PLAIN');
    return;
  }
  if (mechs.includes('LOGIN')) {
    await session.command('AUTH LOGIN', [334], 'AUTH LOGIN');
    await session.command(Buffer.from(user, 'utf8').toString('base64'), [334], 'AUTH LOGIN username');
    await session.command(Buffer.from(pass, 'utf8').toString('base64'), [235], 'AUTH LOGIN password');
    return;
  }
  throw new SmtpError(`server offers no supported AUTH mechanism (advertised: ${mechs.join(' ')})`);
}

// Runs one full SMTP conversation. Never throws for SMTP-level
// failures: they come back as { sent:false, detail }.
async function sendMail(config, message) {
  const host = config.smtpHost;
  const secure = Boolean(config.smtpSecure);
  const port = config.smtpPort || (secure ? 465 : 587);
  const timeoutMs = config.smtpTimeoutMs || 15000;
  const starttlsMode = config.smtpStarttls || 'opportunistic';

  let session = null;
  try {
    const socket = await connectSocket({ host, port, secure, timeoutMs });
    session = new SmtpSession(timeoutMs);
    session.attach(socket);

    const greeting = await session.readReply();
    if (greeting.code !== 220) {
      throw new SmtpError(`unexpected greeting: ${greeting.code} ${greeting.text}`.trim());
    }

    let extensions = await ehlo(session);
    let encrypted = secure;

    if (!secure && extensions.has('STARTTLS')) {
      if (starttlsMode !== 'off') {
        await session.command('STARTTLS', [220], 'STARTTLS');
        await upgradeToTls(session, host, timeoutMs);
        encrypted = true;
        extensions = await ehlo(session); // extensions change after upgrade
      }
    } else if (!secure && starttlsMode === 'require') {
      throw new SmtpError('server does not advertise STARTTLS but SMTP_STARTTLS=require');
    }

    if (config.smtpUser) await authenticate(session, extensions, config);

    await session.command(`MAIL FROM:<${message.from}>`, [250], 'MAIL FROM');
    for (const rcpt of message.recipients) {
      await session.command(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
    }
    await session.command('DATA', [354], 'DATA');
    session.socket.write(`${encodeData(message.raw)}.\r\n`);
    const accepted = await session.readReply();
    if (accepted.code !== 250) {
      throw new SmtpError(`message body refused: ${accepted.code} ${accepted.text}`.trim());
    }

    // Say goodbye and flush before closing, so the QUIT is not lost
    // to the destroy() in the finally block.
    try {
      session.socket.write('QUIT\r\n');
      await new Promise((resolve) => {
        const s = session.socket;
        if (!s || s.destroyed || !s.writable) return resolve();
        const timer = setTimeout(resolve, 500);
        if (timer.unref) timer.unref();
        s.once('error', () => { clearTimeout(timer); resolve(); });
        s.end(() => { clearTimeout(timer); resolve(); });
      });
    } catch { /* peer already gone; the mail was accepted either way */ }
    return {
      sent: true,
      detail: `smtp accepted by ${host}:${port}${encrypted ? ' (tls)' : ''}: ${accepted.code} ${accepted.text}`.trim(),
    };
  } catch (err) {
    return { sent: false, detail: `smtp error: ${err.message}` };
  } finally {
    if (session && session.socket) session.socket.destroy();
  }
}

class EmailNotifier {
  /*
   * Real SMTP notifier (see the SMTP section above). Config comes
   * from loadConfig(): smtpHost/smtpPort/smtpSecure/smtpStarttls/
   * smtpTimeoutMs/smtpUser/smtpPass/smtpFrom + alertEmailTo.
   */
  constructor(config = {}) {
    this.config = config;
    this.name = 'email';
  }

  async send(alert) {
    const config = this.config;
    if (!config.smtpHost) return { sent: false, detail: 'smtp host not configured' };
    const from = stripHeaderInjection(config.smtpFrom || config.smtpUser || '');
    if (!from) return { sent: false, detail: 'SMTP_FROM not configured' };
    const recipients = String(config.alertEmailTo || '')
      .split(',')
      .map((s) => stripHeaderInjection(s))
      .filter(Boolean);
    if (!recipients.length) return { sent: false, detail: 'ALERT_EMAIL_TO not configured' };

    const subject = stripHeaderInjection(
      `[cron-sentinel] ${alert.severity || 'alert'} ${alert.rule || 'alert'} on ${alert.siteId || 'site'}`,
    );
    const body = [
      String(alert.message || ''),
      '',
      `Site: ${alert.siteId || ''}`,
      `Rule: ${alert.rule || ''}`,
      `Severity: ${alert.severity || ''}`,
      `At: ${new Date().toISOString()}`,
    ].join('\n');
    const raw = [
      `From: ${from}`,
      `To: ${recipients.join(', ')}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      body,
    ].join('\n');

    return sendMail(config, { from, recipients, raw });
  }
}

class ConsoleNotifier {
  constructor(log = console.log) {
    this.log = log;
    this.name = 'console';
  }

  async send(alert) {
    this.log(`[cron-sentinel] ALERT ${alert.severity} ${alert.siteId} ${alert.rule}: ${alert.message}`);
    return { sent: true, detail: 'console' };
  }
}

function buildNotifiers(config, fetchImpl) {
  const notifiers = [];
  if (config.webhookUrl) notifiers.push(new WebhookNotifier(config.webhookUrl, fetchImpl));
  if (config.smtpHost) notifiers.push(new EmailNotifier(config));
  if (notifiers.length === 0) notifiers.push(new ConsoleNotifier());
  return notifiers;
}

async function dispatchAlerts(notifiers, alerts) {
  const results = [];
  for (const alert of alerts) {
    for (const notifier of notifiers) {
      const result = await notifier.send(alert);
      results.push({ alert, notifier: notifier.name, ...result });
    }
  }
  return results;
}

module.exports = { WebhookNotifier, EmailNotifier, ConsoleNotifier, buildNotifiers, dispatchAlerts };
