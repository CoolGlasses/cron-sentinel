'use strict';
/*
 * Email notifier tests: a fake SMTP server (node:net, ephemeral
 * localhost port) scripts the server side of the conversation, and
 * each test asserts both the {sent, detail} result and the exact
 * command transcript the client produced. No external network.
 *
 * STARTTLS choice: the real TLS upgrade needs a certificate, which a
 * built-ins-only fake cannot mint, so the upgrade itself is not
 * exercised end-to-end here. What IS pinned: with SMTP_STARTTLS=off
 * the client ignores the advertisement and sends in the clear; with
 * require + no advertisement it refuses before MAIL FROM; with
 * require + advertisement but a peer that cannot complete the
 * handshake it fails closed — no MAIL FROM, no credentials sent.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { EmailNotifier } = require('../src/notifiers');

const ALERT = {
  siteId: 'site-1',
  rule: 'heartbeat-stale',
  severity: 'critical',
  message: 'No heartbeat from https://example.com for 42 minutes.\n.hidden detail line\nThe plugin may be dead.',
};

function startFakeSmtp(options = {}) {
  const state = { transcript: [], dataLines: [], authStage: 0, inData: false };
  const sockets = new Set();

  function handleLine(socket, line) {
    if (state.inData) {
      if (line === '.') {
        state.inData = false;
        socket.write('250 2.0.0 Ok: queued as FAKE123\r\n');
      } else {
        state.dataLines.push(line);
      }
      return;
    }
    if (state.authStage === 1) {
      state.transcript.push(`AUTH-USER ${line}`);
      state.authStage = 2;
      socket.write('334 UGFzc3dvcmQ6\r\n');
      return;
    }
    if (state.authStage === 2) {
      state.transcript.push(`AUTH-PASS ${line}`);
      state.authStage = 0;
      socket.write('235 2.7.0 Accepted\r\n');
      return;
    }
    state.transcript.push(line);
    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) {
      const lines = ['250-fake.example greets'];
      for (const ext of options.extensions || []) lines.push(`250-${ext}`);
      lines.push('250 HELP');
      socket.write(`${lines.join('\r\n')}\r\n`);
    } else if (upper.startsWith('HELO')) {
      socket.write('250 fake.example\r\n');
    } else if (upper === 'STARTTLS') {
      socket.write('220 2.0.0 Ready to start TLS\r\n');
    } else if (upper.startsWith('AUTH PLAIN')) {
      const expected = Buffer.from(`\0${options.authUser}\0${options.authPass}`, 'utf8').toString('base64');
      const ok = line.slice('AUTH PLAIN '.length) === expected;
      socket.write(ok ? '235 2.7.0 Accepted\r\n' : '535 5.7.8 Bad credentials\r\n');
    } else if (upper === 'AUTH LOGIN') {
      state.authStage = 1;
      socket.write('334 VXNlcm5hbWU6\r\n');
    } else if (upper.startsWith('MAIL FROM')) {
      socket.write('250 2.1.0 Ok\r\n');
    } else if (upper.startsWith('RCPT TO')) {
      const code = options.rcptCode || 250;
      socket.write(code === 250 ? '250 2.1.5 Ok\r\n' : `${code} 5.1.1 No such user\r\n`);
    } else if (upper === 'DATA') {
      state.inData = true;
      socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
    } else if (upper === 'QUIT') {
      socket.write('221 2.0.0 Bye\r\n');
      socket.end();
    } else {
      socket.write('502 5.5.2 Command not recognized\r\n');
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    if (!options.silent) socket.write('220 fake.example ESMTP ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        handleLine(socket, line);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        state,
        close: () => new Promise((res) => {
          for (const s of sockets) s.destroy();
          server.close(() => res());
        }),
      });
    });
  });
}

function configFor(port, extra = {}) {
  return {
    smtpHost: '127.0.0.1',
    smtpPort: port,
    smtpSecure: false,
    smtpStarttls: 'off',
    smtpTimeoutMs: 2000,
    smtpUser: '',
    smtpPass: '',
    smtpFrom: 'sentinel@example.com',
    alertEmailTo: 'ops@example.com',
    ...extra,
  };
}

test('plain send: full command sequence, message content, dot-stuffing', async () => {
  const fake = await startFakeSmtp();
  try {
    const notifier = new EmailNotifier(configFor(fake.port));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, true);
    assert.match(result.detail, /250/);

    const t = fake.state.transcript;
    assert.match(t[0], /^EHLO /);
    const mailIdx = t.indexOf('MAIL FROM:<sentinel@example.com>');
    const rcptIdx = t.indexOf('RCPT TO:<ops@example.com>');
    const dataIdx = t.indexOf('DATA');
    assert.ok(mailIdx > 0, 'MAIL FROM after EHLO');
    assert.ok(rcptIdx > mailIdx, 'RCPT TO after MAIL FROM');
    assert.ok(dataIdx > rcptIdx, 'DATA after RCPT TO');
    // QUIT is flushed as the client closes; give the fake a moment
    // to record it, then require it as the final command.
    for (let i = 0; i < 50 && t[t.length - 1] !== 'QUIT'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(t[t.length - 1], 'QUIT');

    const data = fake.state.dataLines;
    assert.ok(data.includes('From: sentinel@example.com'));
    assert.ok(data.includes('To: ops@example.com'));
    assert.ok(data.includes('Subject: [cron-sentinel] critical heartbeat-stale on site-1'));
    assert.ok(data.includes('No heartbeat from https://example.com for 42 minutes.'));
    // The body line ".hidden detail line" must arrive dot-stuffed.
    assert.ok(data.includes('..hidden detail line'));
    assert.ok(!data.includes('.hidden detail line'));
    assert.ok(data.includes('Site: site-1'));
  } finally {
    await fake.close();
  }
});

test('AUTH LOGIN flow when only LOGIN is advertised', async () => {
  const fake = await startFakeSmtp({ extensions: ['AUTH LOGIN'], authUser: 'alice', authPass: 's3cret' });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpUser: 'alice', smtpPass: 's3cret' }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, true);
    const t = fake.state.transcript;
    assert.ok(t.includes('AUTH LOGIN'));
    assert.ok(t.includes(`AUTH-USER ${Buffer.from('alice', 'utf8').toString('base64')}`));
    assert.ok(t.includes(`AUTH-PASS ${Buffer.from('s3cret', 'utf8').toString('base64')}`));
    assert.ok(t.indexOf('AUTH LOGIN') < t.indexOf('MAIL FROM:<sentinel@example.com>'));
  } finally {
    await fake.close();
  }
});

test('AUTH PLAIN is preferred when advertised', async () => {
  const fake = await startFakeSmtp({ extensions: ['AUTH PLAIN LOGIN'], authUser: 'alice', authPass: 's3cret' });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpUser: 'alice', smtpPass: 's3cret' }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, true);
    const expected = Buffer.from('\0alice\0s3cret', 'utf8').toString('base64');
    assert.ok(fake.state.transcript.includes(`AUTH PLAIN ${expected}`));
    assert.ok(!fake.state.transcript.includes('AUTH LOGIN'));
  } finally {
    await fake.close();
  }
});

test('STARTTLS advertised but SMTP_STARTTLS=off: sends in the clear, never issues STARTTLS', async () => {
  const fake = await startFakeSmtp({ extensions: ['STARTTLS'] });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpStarttls: 'off' }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, true);
    assert.ok(!fake.state.transcript.includes('STARTTLS'));
  } finally {
    await fake.close();
  }
});

test('STARTTLS opportunistic with no advertisement: sends in the clear', async () => {
  const fake = await startFakeSmtp({ extensions: [] });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpStarttls: 'opportunistic' }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, true);
    assert.ok(!fake.state.transcript.includes('STARTTLS'));
  } finally {
    await fake.close();
  }
});

test('STARTTLS require with no advertisement: refuses before MAIL FROM', async () => {
  const fake = await startFakeSmtp({ extensions: [] });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpStarttls: 'require' }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, false);
    assert.match(result.detail, /STARTTLS/);
    assert.ok(!fake.state.transcript.some((l) => l.startsWith('MAIL FROM')));
  } finally {
    await fake.close();
  }
});

test('STARTTLS require, upgrade cannot complete: fails closed, no MAIL FROM, no credentials', async () => {
  // The fake answers 220 to STARTTLS but cannot speak TLS, so the
  // handshake must fail; the client must not fall back to plaintext.
  const fake = await startFakeSmtp({ extensions: ['STARTTLS', 'AUTH PLAIN'] });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, {
      smtpStarttls: 'require',
      smtpTimeoutMs: 1500,
      smtpUser: 'alice',
      smtpPass: 's3cret',
    }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, false);
    assert.ok(fake.state.transcript.includes('STARTTLS'));
    assert.ok(!fake.state.transcript.some((l) => l.startsWith('MAIL FROM')));
    assert.ok(!fake.state.transcript.some((l) => l.startsWith('AUTH')));
  } finally {
    await fake.close();
  }
});

test('server rejects RCPT with 550: {sent:false} naming the refusal, no DATA', async () => {
  const fake = await startFakeSmtp({ rcptCode: 550 });
  try {
    const notifier = new EmailNotifier(configFor(fake.port));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, false);
    assert.match(result.detail, /RCPT TO refused: 550/);
    assert.ok(!fake.state.transcript.includes('DATA'));
  } finally {
    await fake.close();
  }
});

test('connection refused: {sent:false} instead of a throw', async () => {
  const fake = await startFakeSmtp();
  const port = fake.port;
  await fake.close(); // nothing listens on this port now
  const notifier = new EmailNotifier(configFor(port, { smtpTimeoutMs: 1000 }));
  const result = await notifier.send(ALERT);
  assert.equal(result.sent, false);
  assert.match(result.detail, /ECONNREFUSED|failed/);
});

test('server never greets: per-command timeout yields {sent:false}', async () => {
  const fake = await startFakeSmtp({ silent: true });
  try {
    const notifier = new EmailNotifier(configFor(fake.port, { smtpTimeoutMs: 300 }));
    const result = await notifier.send(ALERT);
    assert.equal(result.sent, false);
    assert.match(result.detail, /timeout/);
  } finally {
    await fake.close();
  }
});

test('missing ALERT_EMAIL_TO: {sent:false} without connecting', async () => {
  const notifier = new EmailNotifier(configFor(1, { alertEmailTo: '' }));
  const result = await notifier.send(ALERT);
  assert.equal(result.sent, false);
  assert.match(result.detail, /ALERT_EMAIL_TO/);
});
