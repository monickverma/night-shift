import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpTransportOptions {
  readonly host: string;
  readonly port: number;
  readonly secure?: boolean;
  readonly requireTls?: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly timeoutMs?: number;
  readonly ehloDomain?: string;
}

export interface SmtpMessage {
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface SmtpSendResult {
  readonly messageId: string;
  readonly response: string;
}

interface SmtpResponse {
  readonly code: number;
  readonly lines: readonly string[];
  readonly raw: string;
}

const DISALLOWED_EMAIL_CHARS_RE = /[\s<>]/;
const SMTP_RESPONSE_CONT_RE = /^\d{3}-/;
const SMTP_RESPONSE_END_RE = /^(\d{3})[\s$]/;
const NON_ASCII_RE = /[^\x20-\x7E]/;

export function sanitizeHeaderValue(value: string, fieldName: string): string {
  if (value.includes('\r') || value.includes('\n')) {
    throw new Error(`Invalid ${fieldName} header: CR/LF characters are not allowed.`);
  }
  return value.trim();
}

function isValidEmailAddress(candidate: string): boolean {
  if (!candidate || DISALLOWED_EMAIL_CHARS_RE.test(candidate)) {
    return false;
  }
  const atIdx = candidate.indexOf('@');
  if (atIdx <= 0 || candidate.indexOf('@', atIdx + 1) !== -1) {
    return false;
  }
  const domain = candidate.slice(atIdx + 1);
  const dotIdx = domain.lastIndexOf('.');
  return dotIdx > 0 && dotIdx < domain.length - 1;
}

export function extractEmailAddress(raw: string): string {
  const sanitized = sanitizeHeaderValue(raw, 'email address');
  const openIdx = sanitized.indexOf('<');
  const closeIdx = sanitized.indexOf('>');
  const candidate =
    openIdx !== -1 && closeIdx > openIdx
      ? sanitized.slice(openIdx + 1, closeIdx).trim()
      : sanitized;

  if (!isValidEmailAddress(candidate)) {
    throw new Error(`Invalid email address format: "${sanitized}".`);
  }
  return candidate;
}

function encodeBase64Wrapped(content: string): string {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    chunks.push(b64.slice(i, i + 76));
  }
  return chunks.join('\r\n');
}

function encodeSubjectHeader(subject: string): string {
  const clean = sanitizeHeaderValue(subject, 'Subject');
  if (!NON_ASCII_RE.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

export function buildMimeMessage(message: SmtpMessage, messageId: string): string {
  if (message.to.length === 0) {
    throw new Error('Cannot build MIME message without at least one recipient.');
  }
  const fromHeader = sanitizeHeaderValue(message.from, 'From');
  extractEmailAddress(fromHeader);
  const toHeaders = message.to.map((addr) => {
    const clean = sanitizeHeaderValue(addr, 'To');
    extractEmailAddress(clean);
    return clean;
  });
  const safeMessageId = sanitizeHeaderValue(messageId, 'Message-ID');
  const boundary = `----nightshift-${crypto.randomBytes(12).toString('hex')}`;

  const lines = [
    `Date: ${new Date().toUTCString()}`,
    `From: ${fromHeader}`,
    `To: ${toHeaders.join(', ')}`,
    `Subject: ${encodeSubjectHeader(message.subject)}`,
    `Message-ID: ${safeMessageId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeBase64Wrapped(message.text),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeBase64Wrapped(message.html),
    '',
    `--${boundary}--`,
    '',
  ];

  return lines.join('\r\n');
}

export function dotStuffSmtpBody(raw: string): string {
  const normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return normalized
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

class SmtpSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private pendingResolve?: (res: SmtpResponse) => void;
  private pendingReject?: (err: Error) => void;
  private readonly timeoutMs: number;
  private closed = false;

  constructor(socket: net.Socket | tls.TLSSocket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.attachSocketListeners(socket);
  }

  private attachSocketListeners(socket: net.Socket | tls.TLSSocket): void {
    socket.setTimeout(this.timeoutMs);
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('timeout', () => {
      this.rejectPending(new Error(`SMTP connection timed out after ${this.timeoutMs}ms.`));
      this.destroy();
    });
    socket.on('error', (err: Error) => {
      this.rejectPending(err);
    });
    socket.on('close', () => {
      this.closed = true;
      this.rejectPending(new Error('SMTP connection closed unexpectedly.'));
    });
  }

  private detachSocketListeners(socket: net.Socket | tls.TLSSocket): void {
    socket.removeAllListeners('data');
    socket.removeAllListeners('timeout');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
  }

  private handleData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    const parsed = this.tryParseResponse();
    if (parsed && this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = undefined;
      this.pendingReject = undefined;
      resolve(parsed);
    }
  }

  private tryParseResponse(): SmtpResponse | undefined {
    const lines = this.buffer.split('\r\n');
    if (lines.length < 2) {
      return undefined;
    }
    const completeLines = lines.slice(0, -1);
    let endIdx = -1;
    let code = 0;

    for (let i = 0; i < completeLines.length; i += 1) {
      const line = completeLines[i];
      if (SMTP_RESPONSE_CONT_RE.test(line)) {
        continue;
      }
      const match = SMTP_RESPONSE_END_RE.exec(line);
      if (match) {
        code = Number(match[1]);
        endIdx = i;
        break;
      }
    }

    if (endIdx === -1) {
      return undefined;
    }

    const usedLines = completeLines.slice(0, endIdx + 1);
    const remaining = lines.slice(endIdx + 1).join('\r\n');
    this.buffer = remaining;
    return {
      code,
      lines: usedLines,
      raw: usedLines.join('\n'),
    };
  }

  private rejectPending(err: Error): void {
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingResolve = undefined;
      this.pendingReject = undefined;
      reject(err);
    }
  }

  readResponse(): Promise<SmtpResponse> {
    const alreadyBuffered = this.tryParseResponse();
    if (alreadyBuffered) {
      return Promise.resolve(alreadyBuffered);
    }
    if (this.closed) {
      return Promise.reject(new Error('SMTP connection is closed.'));
    }
    return new Promise<SmtpResponse>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
    });
  }

  async command(line: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    const sanitized = sanitizeHeaderValue(line, 'SMTP command');
    const responsePromise = this.readResponse();
    this.socket.write(`${sanitized}\r\n`);
    const res = await responsePromise;
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP command failed with status ${res.code}: ${res.raw}`);
    }
    return res;
  }

  async writeBody(body: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    const responsePromise = this.readResponse();
    this.socket.write(`${body}\r\n.\r\n`);
    const res = await responsePromise;
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP DATA failed with status ${res.code}: ${res.raw}`);
    }
    return res;
  }

  async upgradeToTls(host: string): Promise<void> {
    const rawSocket = this.socket;
    this.detachSocketListeners(rawSocket);
    this.buffer = '';

    await new Promise<void>((resolve, reject) => {
      const tlsSocket = tls.connect({
        socket: rawSocket,
        servername: host,
      });
      const onError = (err: Error): void => {
        tlsSocket.destroy();
        reject(err);
      };
      tlsSocket.once('error', onError);
      tlsSocket.once('secureConnect', () => {
        tlsSocket.off('error', onError);
        this.socket = tlsSocket;
        this.attachSocketListeners(tlsSocket);
        resolve();
      });
    });
  }

  async quit(): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      await this.command('QUIT', [221]);
    } catch {
      // Best-effort QUIT during teardown
    }
  }

  destroy(): void {
    if (!this.closed) {
      this.closed = true;
      this.socket.destroy();
    }
  }
}

function connectSocket(options: SmtpTransportOptions, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = options.secure
      ? tls.connect({
          host: options.host,
          port: options.port,
          servername: options.host,
        })
      : net.createConnection({
          host: options.host,
          port: options.port,
        });

    const readyEvent = options.secure ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`SMTP connect timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const onError = (err: Error): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.once('error', onError);
    socket.once(readyEvent, () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    });
  });
}

function parseCapabilities(ehloResponse: SmtpResponse): {
  readonly supportsStartTls: boolean;
  readonly authMethods: ReadonlySet<string>;
} {
  let supportsStartTls = false;
  const authMethods = new Set<string>();
  for (const line of ehloResponse.lines) {
    const upper = line.slice(4).trim().toUpperCase();
    if (upper === 'STARTTLS') {
      supportsStartTls = true;
    }
    if (upper.startsWith('AUTH ')) {
      for (const method of upper.slice(5).split(/\s+/)) {
        if (method) {
          authMethods.add(method);
        }
      }
    }
  }
  return { supportsStartTls, authMethods };
}

async function authenticateSmtp(
  session: SmtpSession,
  user: string,
  pass: string,
  authMethods: ReadonlySet<string>,
): Promise<void> {
  if (authMethods.size === 0 || authMethods.has('PLAIN')) {
    const payload = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');
    await session.command(`AUTH PLAIN ${payload}`, [235]);
    return;
  }
  if (authMethods.has('LOGIN')) {
    await session.command('AUTH LOGIN', [334]);
    await session.command(Buffer.from(user, 'utf8').toString('base64'), [334]);
    await session.command(Buffer.from(pass, 'utf8').toString('base64'), [235]);
    return;
  }
  throw new Error(`No supported SMTP auth mechanism advertised (${[...authMethods].join(', ')}).`);
}

function generateMessageId(fromEmail: string): string {
  const domain = fromEmail.split('@')[1] ?? 'localhost';
  return `<nightshift-${crypto.randomBytes(10).toString('hex')}@${domain}>`;
}

export async function sendSmtpMail(
  options: SmtpTransportOptions,
  message: SmtpMessage,
): Promise<SmtpSendResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const ehloDomain = sanitizeHeaderValue(options.ehloDomain ?? 'nightshift.local', 'EHLO domain');
  const fromEmail = extractEmailAddress(message.from);
  const recipientEmails = message.to.map((addr) => extractEmailAddress(addr));
  if (recipientEmails.length === 0) {
    throw new Error('At least one email recipient is required.');
  }
  const messageId = generateMessageId(fromEmail);
  const mime = dotStuffSmtpBody(buildMimeMessage(message, messageId));

  const socket = await connectSocket(options, timeoutMs);
  const session = new SmtpSession(socket, timeoutMs);

  try {
    const greeting = await session.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting ${greeting.code}: ${greeting.raw}`);
    }

    let ehlo = await session.command(`EHLO ${ehloDomain}`, [250]);
    let capabilities = parseCapabilities(ehlo);

    if (!options.secure && capabilities.supportsStartTls) {
      await session.command('STARTTLS', [220]);
      await session.upgradeToTls(options.host);
      ehlo = await session.command(`EHLO ${ehloDomain}`, [250]);
      capabilities = parseCapabilities(ehlo);
    } else if (!options.secure && options.requireTls) {
      throw new Error('SMTP server does not advertise STARTTLS, but TLS is required.');
    }

    if (options.user !== undefined && options.pass !== undefined) {
      await authenticateSmtp(session, options.user, options.pass, capabilities.authMethods);
    }

    await session.command(`MAIL FROM:<${fromEmail}>`, [250]);
    for (const recipient of recipientEmails) {
      await session.command(`RCPT TO:<${recipient}>`, [250, 251]);
    }
    await session.command('DATA', [354]);
    const dataRes = await session.writeBody(mime, [250]);
    await session.quit();

    return {
      messageId,
      response: dataRes.raw,
    };
  } finally {
    session.destroy();
  }
}
