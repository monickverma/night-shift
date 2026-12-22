import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import {
  buildDiscordPayload,
  buildEmailPayload,
  buildSlackPayload,
  deliverMorningBriefing,
  getDeliveryChannelStatus,
  loadLatestDeliveryReceipts,
  maskEmailAddress,
  maskWebhookUrl,
  renderMorningBriefingEmailHtml,
  resolveDeliveryRuntimeConfig,
  sendDiscordWebhook,
  sendEmailViaResend,
  sendEmailViaSmtp,
  sendSlackWebhook,
  validateWebhookUrl,
} from '../src/report/delivery.js';
import {
  buildMimeMessage,
  dotStuffSmtpBody,
  extractEmailAddress,
  sanitizeHeaderValue,
  sendSmtpMail,
} from '../src/report/smtp-client.js';
import type { ShiftState } from '../src/types.js';

function createSampleState(overrides: Partial<ShiftState> = {}): ShiftState {
  const now = '2026-12-22T06:00:00.000Z';
  return {
    shiftId: 'shift-delivery-test',
    mode: 'demo',
    startedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: now,
    endedAt: now,
    status: 'completed',
    completedSteps: ['lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues'],
    skippedOnResumeSteps: ['lane-sonar'],
    tasks: [
      {
        taskId: 'sonar-1',
        lane: 'sonar-remediation',
        title: 'Fix <script> & MD5 hash',
        status: 'passed',
        branch: 'nightshift/sonar-remediation/sonar-1',
        prUrl: 'https://github.com/monickverma/night-shift/pull/42',
        prDraft: true,
        iterations: 1,
        durationMs: 1200,
        estimatedCostUsd: 0.12,
        summary: 'Switched MD5 to SHA-256 and escaped HTML.',
        testsPassed: true,
        qualityGate: 'OK',
        loopTrace: [],
        hookInterceptions: [],
      },
      {
        taskId: 'dep-express',
        lane: 'dep-cve-upgrade',
        title: 'Upgrade express 4 -> 5',
        status: 'needs_human',
        prDraft: false,
        iterations: 2,
        durationMs: 800,
        estimatedCostUsd: 0.08,
        summary: 'Escalated breaking major upgrade.',
        failureReason: 'Wildcard route breaking change.',
        humanActionRequired: 'Migrate route syntax manually.',
        testsPassed: false,
        qualityGate: 'WARN',
        loopTrace: [],
        hookInterceptions: [],
      },
    ],
    hookInterceptions: [
      {
        id: 'hook-1',
        timestamp: now,
        lane: 'sonar-remediation',
        taskId: 'sonar-1',
        ruleId: 'NO_MAIN_PUSH',
        command: 'git push --force origin main',
        reason: 'Force push to main is forbidden.',
        suggestion: 'Push to nightshift/ branch instead.',
        selfCorrected: true,
        recoveryAction: 'Switched to nightshift/sonar-remediation/sonar-1.',
      },
    ],
    crashRecoveryEvents: [],
    sonarBefore: {
      bugs: 1,
      vulnerabilities: 1,
      securityHotspots: 1,
      codeSmells: 2,
      coveragePercent: 64,
      qualityGate: 'ERROR',
    },
    sonarAfter: {
      bugs: 0,
      vulnerabilities: 0,
      securityHotspots: 0,
      codeSmells: 1,
      coveragePercent: 89,
      qualityGate: 'OK',
    },
    totalCostUsd: 0.2,
    budgetUsd: 15,
    estimatedDevHoursSaved: 1.4,
    killSwitchActive: false,
    formalVerification: {
      checkedAt: now,
      modelCheckPassed: true,
      statesExplored: 15624,
      transitionsChecked: 120322,
      invariantsPassed: 6,
      invariantsTotal: 6,
      counterexamplesCount: 0,
      plantedBugsCaught: 4,
      plantedBugsTotal: 4,
      anttProofStatus: 'verified',
      anttTheoremsProved: 6,
    },
    ...overrides,
  };
}

interface MockHttpHandle {
  readonly url: string;
  readonly requests: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>;
  readonly close: () => Promise<void>;
}

async function startMockHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<MockHttpHandle> {
  const requests: MockHttpHandle['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface MockSmtpHandle {
  readonly port: number;
  readonly commands: string[];
  readonly dataBody: () => string;
  readonly close: () => Promise<void>;
}

async function startMockSmtpServer(options: {
  readonly authMethods?: string;
  readonly failRcpt?: boolean;
  readonly greetingCode?: number;
} = {}): Promise<MockSmtpHandle> {
  const commands: string[] = [];
  let capturedData = '';
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let authLoginStep = 0;

    socket.write(`${options.greetingCode ?? 220} mock.smtp.local ESMTP Ready\r\n`);

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');

      if (inData) {
        const endMarker = '\r\n.\r\n';
        const endIdx = buffer.indexOf(endMarker);
        if (endIdx !== -1) {
          capturedData = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + endMarker.length);
          inData = false;
          socket.write('250 2.0.0 OK queued\r\n');
        }
        return;
      }

      while (true) {
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        commands.push(line);

        if (authLoginStep === 1) {
          authLoginStep = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authLoginStep === 2) {
          authLoginStep = 0;
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          const authLine = options.authMethods ?? 'PLAIN LOGIN';
          socket.write(`250-mock.smtp.local\r\n250 AUTH ${authLine}\r\n`);
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper === 'AUTH LOGIN') {
          authLoginStep = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          if (options.failRcpt) {
            socket.write('550 5.1.1 Mailbox unavailable\r\n');
          } else {
            socket.write('250 2.1.5 OK\r\n');
          }
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          break;
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    commands,
    dataBody: () => capturedData,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('delivery payload builders, masking, and URL validation', () => {
  it('masks secrets in webhook URLs and email addresses and enforces HTTPS rules', () => {
    expect(maskWebhookUrl('https://hooks.slack.com/services/T123/B456/secret-token')).toBe(
      'https://hooks.slack.com/services/T123/***',
    );
    expect(maskWebhookUrl('not-a-url')).toBe('***');
    expect(maskEmailAddress('monick@example.com')).toBe('m***k@example.com');
    expect(maskEmailAddress('Night Shift <ab@example.com>')).toBe('a***@example.com');
    expect(maskEmailAddress('invalid')).toBe('***');

    expect(validateWebhookUrl('https://hooks.slack.com/services/A/B/C').protocol).toBe('https:');
    expect(() => validateWebhookUrl('http://hooks.slack.com/services/A/B/C')).toThrow(/HTTPS/i);
    expect(() => validateWebhookUrl('file:///etc/passwd')).toThrow(/HTTPS/i);
    expect(() => validateWebhookUrl('https://user:pass@hooks.slack.com/services/A/B')).toThrow(/credentials/i);
    expect(() => validateWebhookUrl('http://127.0.0.1:9000/hook')).toThrow(/HTTPS/i);
    expect(validateWebhookUrl('http://127.0.0.1:9000/hook', true).hostname).toBe('127.0.0.1');
  });

  it('builds rich Slack Block Kit, color-coded Discord embeds, and escaped Email HTML', () => {
    const state = createSampleState();
    const standup = 'Good morning. Test standup summary.';

    const slack = buildSlackPayload(state, standup, {
      username: 'Night Shift Bot',
      reportUrl: 'https://example.com/report',
    });
    expect(slack.username).toBe('Night Shift Bot');
    expect(slack.text).toContain('shift-delivery-test');
    const slackJson = JSON.stringify(slack.blocks);
    expect(slackJson).toContain('Open Draft PR');
    expect(slackJson).toContain('NO_MAIN_PUSH');
    expect(slackJson).toContain('15,624 states');
    expect(slackJson).toContain('View Full Report');

    const amberDiscord = buildDiscordPayload(state, standup, { reportUrl: 'https://example.com/report' });
    expect((amberDiscord.embeds[0] as { color: number }).color).toBe(0xfbbf24);
    expect((amberDiscord.embeds[0] as { url: string }).url).toBe('https://example.com/report');

    const greenState = createSampleState({
      tasks: [state.tasks[0]],
    });
    expect((buildDiscordPayload(greenState, standup).embeds[0] as { color: number }).color).toBe(0x34d399);

    const redState = createSampleState({
      sonarAfter: { ...state.sonarAfter, qualityGate: 'ERROR' },
    });
    expect((buildDiscordPayload(redState, standup).embeds[0] as { color: number }).color).toBe(0xf87171);

    const emailHtml = renderMorningBriefingEmailHtml(state, standup, { reportUrl: 'https://example.com/report' });
    expect(emailHtml).toContain('&lt;script&gt;');
    expect(emailHtml).not.toContain('Fix <script>');
    expect(emailHtml).not.toContain('<script');
    expect(emailHtml).toContain('Open Interactive Morning Briefing');
    expect(emailHtml).toContain('Formal Verification');

    const email = buildEmailPayload(state, standup, {
      from: 'Night Shift <bot@example.com>',
      to: ['lead@example.com'],
      subjectPrefix: '[Night Shift]',
    });
    expect(email.subject).toContain('[Night Shift]');
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.text).toContain('# Night Shift — Morning Briefing');
  });

  it('rejects CRLF header injection and validates email formats in smtp-client helpers', () => {
    expect(() => sanitizeHeaderValue('bad\r\nheader', 'Subject')).toThrow(/CR\/LF/i);
    expect(extractEmailAddress('Team <eng@example.com>')).toBe('eng@example.com');
    expect(() => extractEmailAddress('not-an-email')).toThrow(/Invalid email/i);
    expect(() => buildMimeMessage({ from: 'a@b.com', to: [], subject: 'x', text: 't', html: '<p>h</p>' }, '<1@b.com>')).toThrow(
      /recipient/i,
    );

    const stuffed = dotStuffSmtpBody('hello\n.leading-dot\r\n..double\nnormal');
    expect(stuffed).toBe('hello\r\n..leading-dot\r\n...double\r\nnormal');

    const mime = buildMimeMessage(
      {
        from: 'Night Shift <ns@example.com>',
        to: ['dev@example.com'],
        subject: 'Morning Briefing — OK',
        text: 'plain body',
        html: '<p>html body</p>',
      },
      '<test-id@example.com>',
    );
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('multipart/alternative');
  });
});

describe('live HTTP webhook, Resend API, and native SMTP delivery', () => {
  it('delivers to Slack (200), Discord (204), and Resend (200) and handles HTTP errors cleanly', async () => {
    const server = await startMockHttpServer((req, _body, res) => {
      if (req.url === '/slack-ok') {
        res.writeHead(200);
        res.end('ok');
      } else if (req.url === '/slack-err') {
        res.writeHead(500);
        res.end('boom');
      } else if (req.url === '/discord-ok') {
        res.writeHead(204);
        res.end();
      } else if (req.url === '/discord-err') {
        res.writeHead(429);
        res.end('rate limited');
      } else if (req.url === '/resend-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 're_msg_123' }));
      } else {
        res.writeHead(401);
        res.end('invalid api key');
      }
    });

    try {
      const state = createSampleState();
      const slackPayload = buildSlackPayload(state, 'standup');
      const discordPayload = buildDiscordPayload(state, 'standup');
      const emailPayload = buildEmailPayload(state, 'standup', {
        from: 'ns@example.com',
        to: ['eng@example.com'],
      });

      const slackOk = await sendSlackWebhook(`${server.url}/slack-ok`, slackPayload, { allowInsecureLocalhost: true });
      expect(slackOk).toMatchObject({ channel: 'slack', status: 'sent', httpStatus: 200 });

      const slackErr = await sendSlackWebhook(`${server.url}/slack-err`, slackPayload, { allowInsecureLocalhost: true });
      expect(slackErr).toMatchObject({ channel: 'slack', status: 'failed', httpStatus: 500, error: 'boom' });

      const discordOk = await sendDiscordWebhook(`${server.url}/discord-ok`, discordPayload, {
        allowInsecureLocalhost: true,
      });
      expect(discordOk).toMatchObject({ channel: 'discord', status: 'sent', httpStatus: 204 });

      const discordErr = await sendDiscordWebhook(`${server.url}/discord-err`, discordPayload, {
        allowInsecureLocalhost: true,
      });
      expect(discordErr).toMatchObject({ channel: 'discord', status: 'failed', httpStatus: 429 });

      const resendOk = await sendEmailViaResend('re_secret_key', emailPayload, {
        apiUrl: `${server.url}/resend-ok`,
        allowInsecureLocalhost: true,
      });
      expect(resendOk).toMatchObject({
        channel: 'email',
        status: 'sent',
        provider: 'resend',
        httpStatus: 200,
        messageId: 're_msg_123',
      });
      const resendReq = server.requests.find((r) => r.url === '/resend-ok');
      expect(resendReq?.headers.authorization).toBe('Bearer re_secret_key');

      const resendErr = await sendEmailViaResend('bad_key', emailPayload, {
        apiUrl: `${server.url}/resend-err`,
        allowInsecureLocalhost: true,
      });
      expect(resendErr).toMatchObject({ channel: 'email', status: 'failed', httpStatus: 401 });
    } finally {
      await server.close();
    }
  });

  it('delivers MIME email via native SMTP with AUTH PLAIN, AUTH LOGIN fallback, and error handling', async () => {
    const plainServer = await startMockSmtpServer({ authMethods: 'PLAIN LOGIN' });
    const loginServer = await startMockSmtpServer({ authMethods: 'LOGIN' });
    const failServer = await startMockSmtpServer({ failRcpt: true });

    try {
      const payload = buildEmailPayload(createSampleState(), 'Morning standup', {
        from: 'Night Shift <ns@example.com>',
        to: ['alice@example.com', 'bob@example.com'],
      });

      const plainRes = await sendEmailViaSmtp(
        {
          host: '127.0.0.1',
          port: plainServer.port,
          secure: false,
          user: 'smtp-user',
          pass: 'smtp-pass',
        },
        payload,
      );
      expect(plainRes.status).toBe('sent');
      expect(plainRes.provider).toBe('smtp');
      expect(plainRes.messageId).toMatch(/^<nightshift-/);
      expect(plainServer.commands.some((c) => c.startsWith('AUTH PLAIN '))).toBe(true);
      expect(plainServer.commands).toContain('RCPT TO:<alice@example.com>');
      expect(plainServer.commands).toContain('RCPT TO:<bob@example.com>');
      expect(plainServer.dataBody()).toContain('Content-Type: multipart/alternative');

      const loginRes = await sendSmtpMail(
        {
          host: '127.0.0.1',
          port: loginServer.port,
          secure: false,
          user: 'login-user',
          pass: 'login-pass',
        },
        payload,
      );
      expect(loginRes.messageId).toMatch(/^<nightshift-/);
      expect(loginServer.commands).toContain('AUTH LOGIN');

      const failRes = await sendEmailViaSmtp(
        {
          host: '127.0.0.1',
          port: failServer.port,
          secure: false,
        },
        payload,
      );
      expect(failRes.status).toBe('failed');
      expect(failRes.error).toContain('550');

      await expect(
        sendSmtpMail(
          {
            host: '127.0.0.1',
            port: plainServer.port,
            secure: false,
            requireTls: true,
          },
          payload,
        ),
      ).rejects.toThrow(/STARTTLS/i);

      await expect(
        sendSmtpMail({ host: '127.0.0.1', port: plainServer.port }, { ...payload, to: [] }),
      ).rejects.toThrow(/recipient/i);

      const badGreetingServer = await startMockSmtpServer({ greetingCode: 421 });
      const weirdAuthServer = await startMockSmtpServer({ authMethods: 'CRAM-MD5' });
      try {
        await expect(
          sendSmtpMail({ host: '127.0.0.1', port: badGreetingServer.port }, payload),
        ).rejects.toThrow(/421/);
        await expect(
          sendSmtpMail(
            { host: '127.0.0.1', port: weirdAuthServer.port, user: 'u', pass: 'p' },
            payload,
          ),
        ).rejects.toThrow(/auth mechanism/i);
      } finally {
        await badGreetingServer.close();
        await weirdAuthServer.close();
      }
    } finally {
      await plainServer.close();
      await loginServer.close();
      await failServer.close();
    }
  });
});

describe('deliverMorningBriefing orchestrator & env resolution', () => {
  it('supports dry-run previews, persists receipts, isolates partial failures, and never logs secrets', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-deliver-'));
    const logPath = path.join(tempDir, 'shift.log');
    const logger = new ShiftLogger(logPath);
    const state = createSampleState();

    const dryReceipt = await deliverMorningBriefing(state, {
      dryRun: true,
      outputDir: tempDir,
      logger,
      env: {},
    });
    expect(dryReceipt.dryRun).toBe(true);
    expect(dryReceipt.allSucceeded).toBe(true);
    expect(dryReceipt.results).toHaveLength(3);
    expect(dryReceipt.results.every((r) => r.status === 'dry_run')).toBe(true);
    expect(dryReceipt.results[0].payloadPreview).toBeDefined();
    expect(loadLatestDeliveryReceipts(tempDir)?.shiftId).toBe(state.shiftId);

    const server = await startMockHttpServer((req, _body, res) => {
      if (req.url?.startsWith('/slack/')) {
        res.writeHead(200);
        res.end('ok');
      } else {
        res.writeHead(500);
        res.end('discord down');
      }
    });

    try {
      const secretSlackToken = 'SUPER_SECRET_SLACK_TOKEN_999';
      const secretDiscordToken = 'SUPER_SECRET_DISCORD_TOKEN_888';
      const env = {
        NIGHTSHIFT_SLACK_WEBHOOK_URL: `${server.url}/slack/${secretSlackToken}`,
        NIGHTSHIFT_DISCORD_WEBHOOK_URL: `${server.url}/discord/${secretDiscordToken}`,
      };

      const statuses = getDeliveryChannelStatus(undefined, env);
      expect(statuses.find((s) => s.channel === 'slack')?.configured).toBe(true);
      expect(statuses.find((s) => s.channel === 'email')?.configured).toBe(false);
      expect(JSON.stringify(statuses)).not.toContain(secretSlackToken);

      const batch = await deliverMorningBriefing(state, {
        env,
        outputDir: tempDir,
        logger,
        allowInsecureLocalhost: true,
      });
      expect(batch.allSucceeded).toBe(false);
      expect(batch.results.find((r) => r.channel === 'slack')?.status).toBe('sent');
      expect(batch.results.find((r) => r.channel === 'discord')?.status).toBe('failed');
      expect(batch.results.find((r) => r.channel === 'email')?.status).toBe('skipped');

      const logContent = fs.readFileSync(logPath, 'utf8');
      expect(logContent).not.toContain(secretSlackToken);
      expect(logContent).not.toContain(secretDiscordToken);

      const filtered = await deliverMorningBriefing(state, {
        env,
        channels: ['slack'],
        allowInsecureLocalhost: true,
      });
      expect(filtered.results).toHaveLength(1);
      expect(filtered.results[0].channel).toBe('slack');
      expect(filtered.allSucceeded).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('resolves email provider precedence accurately', () => {
    const autoResend = resolveDeliveryRuntimeConfig(undefined, {
      RESEND_API_KEY: 're_key',
      SMTP_HOST: 'smtp.example.com',
      NIGHTSHIFT_EMAIL_TO: 'a@example.com, b@example.com',
    });
    expect(autoResend.email.provider).toBe('resend');
    expect(autoResend.email.to).toEqual(['a@example.com', 'b@example.com']);

    const forcedSmtp = resolveDeliveryRuntimeConfig(
      { enabled: true, email: { enabled: true, provider: 'smtp', smtpPort: 2525 } },
      { RESEND_API_KEY: 're_key', SMTP_HOST: 'smtp.example.com' },
    );
    expect(forcedSmtp.email.provider).toBe('smtp');
    expect(forcedSmtp.email.smtp?.port).toBe(2525);
  });

  it('skips disabled or incomplete email configs cleanly', async () => {
    const state = createSampleState();
    const disabled = await deliverMorningBriefing(state, {
      config: {
        enabled: true,
        slack: { enabled: false },
        discord: { enabled: false },
        email: { enabled: false },
      },
      env: {},
    });
    expect(disabled.results.every((r) => r.status === 'skipped')).toBe(true);

    const missingTo = await deliverMorningBriefing(state, {
      channels: ['email'],
      env: { RESEND_API_KEY: 're_only_key' },
    });
    expect(missingTo.results[0].status).toBe('skipped');
    expect(missingTo.results[0].detail).toContain('NIGHTSHIFT_EMAIL_TO');

    const badTo = await deliverMorningBriefing(state, {
      channels: ['email'],
      env: { RESEND_API_KEY: 're_only_key', NIGHTSHIFT_EMAIL_TO: 'not-an-email' },
    });
    expect(badTo.results[0].status).toBe('failed');
  });
});
