import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http, { type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { BrowserVerifyConfig } from '../config.js';
import { isKillSwitchActive } from '../hooks/guardrails.js';
import type { ShiftLogger } from '../logging/shift-logger.js';
import type { BrainHandsLoopEntry, BrowserVerifyResult, LaneId } from '../types.js';
import { resolveSystemBinary } from './worktree.js';

export interface BrowserVerifyOptions {
  readonly worktreePath: string;
  readonly lane: LaneId;
  readonly taskId: string;
  readonly diffPreview?: string;
  readonly changedFiles?: readonly string[];
  readonly entryFile?: string;
  readonly screenshotDir?: string;
  readonly browserPath?: string;
  readonly timeoutMs?: number;
  readonly failOnConsoleError?: boolean;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly force?: boolean;
  readonly enabled?: boolean;
  readonly killSwitchPath?: string;
}

const UI_EXT_RE = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|svg)$/i;
const UI_DIR_RE = /(?:^|\/)(?:public|ui|components|pages|views|dashboard)\//i;
const TEST_FILE_RE = /\.(?:test|spec)\.[^/]+$/i;
const SAFE_NAME_RE = /[^a-zA-Z0-9._-]/g;

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const BROWSER_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'DISPLAY',
  'XDG_RUNTIME_DIR',
]);

function getBrowserCandidates(): readonly string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ...(localAppData ? [path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    return candidates;
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
}

export function resolveHeadlessBrowser(explicitPath?: string): string | undefined {
  const ordered = [
    ...(explicitPath ? [explicitPath] : []),
    ...(process.env.NIGHTSHIFT_BROWSER_PATH ? [process.env.NIGHTSHIFT_BROWSER_PATH] : []),
    ...getBrowserCandidates(),
  ];
  for (const candidate of ordered) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function isUiFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').trim();
  if (!normalized || TEST_FILE_RE.test(normalized)) {
    return false;
  }
  return UI_EXT_RE.test(normalized) || UI_DIR_RE.test(normalized);
}

function parseDiffFiles(diffPreview?: string): string[] {
  if (!diffPreview) {
    return [];
  }
  const files: string[] = [];
  for (const rawLine of diffPreview.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ b/')) {
      files.push(rawLine.slice('+++ b/'.length).trim());
    } else if (rawLine.startsWith('+++ ')) {
      const candidate = rawLine.slice('+++ '.length).trim();
      if (candidate !== '/dev/null') {
        files.push(candidate);
      }
    }
  }
  return files;
}

function readGitChangedFiles(worktreePath: string): string[] {
  const gitMarker = path.join(worktreePath, '.git');
  if (!fs.existsSync(gitMarker)) {
    return [];
  }
  try {
    const gitExe = resolveSystemBinary('git');
    const tracked = execFileSync(gitExe, ['diff', '--name-only'], {
      cwd: worktreePath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const untracked = execFileSync(gitExe, ['ls-files', '--others', '--exclude-standard'], {
      cwd: worktreePath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return `${tracked}\n${untracked}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function detectChangedUiFiles(
  worktreePath: string,
  diffPreview?: string,
  explicitChangedFiles?: readonly string[],
): string[] {
  const all = [
    ...(explicitChangedFiles ?? []),
    ...readGitChangedFiles(worktreePath),
    ...parseDiffFiles(diffPreview),
  ];
  const unique = new Set<string>();
  for (const file of all) {
    const normalized = file.replaceAll('\\', '/').trim();
    if (isUiFilePath(normalized)) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

function resolveInsideRoot(rootDir: string, relativePath: string): string | undefined {
  const base = path.resolve(rootDir);
  const candidate = path.resolve(base, relativePath);
  const rel = path.relative(base, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return undefined;
  }
  return candidate;
}

export function resolveHtmlEntry(
  worktreePath: string,
  uiFiles: readonly string[],
  explicitEntry?: string,
): { readonly rootDir: string; readonly entryRelPath: string } | undefined {
  if (explicitEntry) {
    const resolved = path.isAbsolute(explicitEntry)
      ? path.resolve(explicitEntry)
      : resolveInsideRoot(worktreePath, explicitEntry);
    if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return { rootDir: path.dirname(resolved), entryRelPath: path.basename(resolved) };
    }
    return undefined;
  }

  for (const rel of uiFiles) {
    if (/\.(?:html?)$/i.test(rel)) {
      const candidate = resolveInsideRoot(worktreePath, rel);
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { rootDir: path.dirname(candidate), entryRelPath: path.basename(candidate) };
      }
    }
  }

  for (const rel of uiFiles) {
    const candidate = resolveInsideRoot(worktreePath, rel);
    if (!candidate) {
      continue;
    }
    let dir = path.dirname(candidate);
    const root = path.resolve(worktreePath);
    while (dir.startsWith(root)) {
      const indexHtml = path.join(dir, 'index.html');
      if (fs.existsSync(indexHtml) && fs.statSync(indexHtml).isFile()) {
        return { rootDir: dir, entryRelPath: 'index.html' };
      }
      if (dir === root) {
        break;
      }
      dir = path.dirname(dir);
    }
  }

  const fallbacks = [
    path.join('src', 'dashboard', 'public', 'index.html'),
    path.join('public', 'index.html'),
    path.join('dist', 'index.html'),
    'index.html',
  ];
  for (const rel of fallbacks) {
    const candidate = resolveInsideRoot(worktreePath, rel);
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { rootDir: path.dirname(candidate), entryRelPath: path.basename(candidate) };
    }
  }
  return undefined;
}

function buildSanitizedBrowserEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && BROWSER_ENV_ALLOWLIST.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

function serveStaticAsset(rootDir: string, urlPath: string, entryRelPath: string, res: ServerResponse): void {
  if (urlPath === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const rawRel = urlPath === '/' ? entryRelPath : urlPath.replace(/^\/+/, '');
  const candidate = resolveInsideRoot(rootDir, rawRel);
  if (!candidate) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(candidate).toLowerCase();
  res.writeHead(200, { 'Content-Type': STATIC_MIME_TYPES[ext] ?? 'application/octet-stream' });
  fs.createReadStream(candidate).pipe(res);
}

async function startLoopbackServer(
  rootDir: string,
  entryRelPath: string,
): Promise<{ readonly url: string; readonly origin: string; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url ?? '/').split('?')[0] ?? '/';
    serveStaticAsset(rootDir, cleanPath, entryRelPath, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral loopback server for browser_verify.');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  const url = `${origin}/${entryRelPath.replaceAll('\\', '/')}`;
  return {
    url,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function waitForDebugPort(userDataDir: string, child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const activePortFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    let settled = false;

    const finish = (port?: number, err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(timer);
      if (err) {
        reject(err);
      } else {
        resolve(port!);
      }
    };

    const onStderr = (chunk: Buffer): void => {
      const match = /DevTools listening on ws:\/\/[^:]+:(\d+)\//i.exec(chunk.toString('utf8'));
      if (match) {
        finish(Number(match[1]));
      }
    };
    child.stderr?.on('data', onStderr);
    child.once('exit', (code) => {
      finish(undefined, new Error(`Headless browser exited before CDP started (code=${String(code)}).`));
    });
    child.once('error', (err) => {
      finish(undefined, err);
    });

    const timer = setInterval(() => {
      if (fs.existsSync(activePortFile)) {
        const firstLine = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]?.trim();
        const port = Number(firstLine);
        if (Number.isInteger(port) && port > 0) {
          finish(port);
          return;
        }
      }
      if (Date.now() >= deadline) {
        finish(undefined, new Error(`Timed out after ${timeoutMs}ms waiting for headless browser CDP port.`));
      }
    }, 50);
  });
}

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message?: string };
}

class MinimalCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly eventListeners = new Set<(method: string, params: Record<string, unknown>) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      let msg: CdpMessage;
      try {
        msg = JSON.parse(raw) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id);
        if (!waiter) {
          return;
        }
        this.pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message ?? 'CDP command failed'));
        } else {
          waiter.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const params = msg.params ?? {};
        for (const listener of this.eventListeners) {
          listener(msg.method, params);
        }
      }
    });
  }

  static async connect(wsUrl: string, timeoutMs: number): Promise<MinimalCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connection timed out.')), timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connection failed.'));
      });
    });
    return new MinimalCdpClient(ws);
  }

  onEvent(listener: (method: string, params: Record<string, unknown>) => void): void {
    this.eventListeners.add(listener);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(new Error('CDP client closed.'));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // Ignore close errors
    }
  }
}

async function openPageWebSocketUrl(debugPort: number): Promise<string> {
  const newTargetRes = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
  if (newTargetRes.ok) {
    const payload = (await newTargetRes.json()) as { webSocketDebuggerUrl?: string };
    if (payload.webSocketDebuggerUrl) {
      return payload.webSocketDebuggerUrl;
    }
  }
  const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!listRes.ok) {
    throw new Error(`Failed to list CDP targets (HTTP ${listRes.status}).`);
  }
  const targets = (await listRes.json()) as { type?: string; webSocketDebuggerUrl?: string }[];
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('No debuggable page target returned by headless browser.');
  }
  return pageTarget.webSocketDebuggerUrl;
}

function recordCdpDiagnosticEvent(
  method: string,
  params: Record<string, unknown>,
  origin: string,
  consoleErrors: string[],
  pageErrors: string[],
  failedRequests: string[],
): void {
  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    pageErrors.push(details?.exception?.description ?? details?.text ?? 'Uncaught runtime exception');
    return;
  }
  if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
    const args = Array.isArray(params.args) ? params.args : [];
    const text = args
      .map((a) => {
        const obj = a as { value?: unknown; description?: string };
        return typeof obj.value === 'string' ? obj.value : (obj.description ?? String(obj.value ?? ''));
      })
      .join(' ')
      .trim();
    consoleErrors.push(text || 'console.error');
    return;
  }
  if (method === 'Log.entryAdded') {
    const entry = params.entry as { level?: string; text?: string; url?: string } | undefined;
    if (entry?.level === 'error' && (!entry.url || entry.url.startsWith(origin))) {
      consoleErrors.push(entry.text ?? 'Browser log error');
    }
    return;
  }
  if (method === 'Network.responseReceived') {
    const resp = params.response as { url?: string; status?: number } | undefined;
    if (resp?.url?.startsWith(origin) && typeof resp.status === 'number' && resp.status >= 400) {
      failedRequests.push(`${resp.status} ${resp.url}`);
    }
  }
}

async function cleanupUserDataDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
}

function buildSkippedResult(
  startedAt: number,
  reason: NonNullable<BrowserVerifyResult['skippedReason']>,
  uiFilesChanged: readonly string[],
  detail: string,
  passed = true,
): BrowserVerifyResult {
  return {
    ran: false,
    passed,
    uiFilesChanged,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    durationMs: Date.now() - startedAt,
    skippedReason: reason,
    detail,
  };
}

export async function runBrowserVerify(options: BrowserVerifyOptions): Promise<BrowserVerifyResult> {
  const startedAt = Date.now();
  if (options.enabled === false) {
    return buildSkippedResult(startedAt, 'disabled', [], 'Headless browser_verify disabled in config.');
  }
  if (isKillSwitchActive(options.killSwitchPath)) {
    return buildSkippedResult(
      startedAt,
      'kill_switch_active',
      [],
      'Kill switch active — refused to launch headless browser_verify.',
      false,
    );
  }

  const worktreePath = path.resolve(options.worktreePath);
  const uiFilesChanged = detectChangedUiFiles(worktreePath, options.diffPreview, options.changedFiles);
  if (uiFilesChanged.length === 0 && !options.force && !options.entryFile) {
    return buildSkippedResult(startedAt, 'no_ui_changes', [], 'No UI files changed in task diff.');
  }

  const browserPath = resolveHeadlessBrowser(options.browserPath);
  if (!browserPath) {
    return buildSkippedResult(
      startedAt,
      'browser_not_found',
      uiFilesChanged,
      'No Chrome/Chromium/Edge binary found; skipped headless browser_verify honestly.',
    );
  }

  const entry = resolveHtmlEntry(worktreePath, uiFilesChanged, options.entryFile);
  if (!entry) {
    return buildSkippedResult(
      startedAt,
      'no_html_entry',
      uiFilesChanged,
      `UI files changed (${uiFilesChanged.join(', ')}) but no servable HTML entry file was found.`,
    );
  }

  const timeoutMs = options.timeoutMs ?? 15_000;
  const width = options.viewport?.width ?? 1280;
  const height = options.viewport?.height ?? 800;
  const failOnConsoleError = options.failOnConsoleError ?? true;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-bv-'));
  const server = await startLoopbackServer(entry.rootDir, entry.entryRelPath);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  let child: ChildProcess | undefined;
  let cdp: MinimalCdpClient | undefined;

  try {
    child = spawn(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--mute-audio',
        '--remote-debugging-port=0',
        `--window-size=${width},${height}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      {
        env: buildSanitizedBrowserEnv(),
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );

    const debugPort = await waitForDebugPort(userDataDir, child, timeoutMs);
    const pageWsUrl = await openPageWebSocketUrl(debugPort);
    cdp = await MinimalCdpClient.connect(pageWsUrl, timeoutMs);

    let resolveLoad!: () => void;
    const loaded = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    cdp.onEvent((method, params) => {
      if (method === 'Page.loadEventFired') {
        resolveLoad();
        return;
      }
      recordCdpDiagnosticEvent(method, params, server.origin, consoleErrors, pageErrors, failedRequests);
    });

    await cdp.send('Page.enable', {}, timeoutMs);
    await cdp.send('Runtime.enable', {}, timeoutMs);
    await cdp.send('Log.enable', {}, timeoutMs);
    await cdp.send('Network.enable', {}, timeoutMs);
    await cdp.send('Page.navigate', { url: server.url }, timeoutMs);
    await Promise.race([
      loaded,
      new Promise<void>((resolve) => setTimeout(resolve, Math.min(timeoutMs, 5_000))),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const evalRes = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `JSON.stringify({ title: document.title || '', bodyLen: document.body ? document.body.innerHTML.trim().length : 0, overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) })`,
        returnByValue: true,
      },
      timeoutMs,
    );
    const rawEval = (evalRes.result as { value?: string } | undefined)?.value ?? '{}';
    const domStats = JSON.parse(rawEval) as { title?: string; bodyLen?: number; overflow?: number };

    let screenshotPath: string | undefined;
    if (options.screenshotDir) {
      fs.mkdirSync(options.screenshotDir, { recursive: true });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, timeoutMs);
      if (typeof shot.data === 'string' && shot.data.length > 0) {
        const safeLane = options.lane.replace(SAFE_NAME_RE, '-');
        const safeTask = options.taskId.replace(SAFE_NAME_RE, '-');
        screenshotPath = path.join(options.screenshotDir, `${safeLane}-${safeTask}.png`);
        fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
      }
    }

    const domRendered = (domStats.bodyLen ?? 0) > 0;
    const passed =
      domRendered &&
      pageErrors.length === 0 &&
      failedRequests.length === 0 &&
      (!failOnConsoleError || consoleErrors.length === 0);
    const detail = passed
      ? `Headless browser_verify passed (${server.url}, title="${domStats.title ?? ''}", overflow=${domStats.overflow ?? 0}px, 0 errors).`
      : `Headless browser_verify FAILED (domRendered=${String(domRendered)}, pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}, failedRequests=${failedRequests.length}).`;

    return {
      ran: true,
      passed,
      targetUrl: server.url,
      entryFile: path.join(entry.rootDir, entry.entryRelPath),
      browserPath,
      uiFilesChanged,
      consoleErrors,
      pageErrors,
      failedRequests,
      screenshotPath,
      title: domStats.title,
      horizontalOverflowPx: domStats.overflow,
      durationMs: Date.now() - startedAt,
      detail,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ran: true,
      passed: false,
      targetUrl: server.url,
      entryFile: path.join(entry.rootDir, entry.entryRelPath),
      browserPath,
      uiFilesChanged,
      consoleErrors,
      pageErrors: [...pageErrors, msg],
      failedRequests,
      durationMs: Date.now() - startedAt,
      detail: `Headless browser_verify errored: ${msg}`,
    };
  } finally {
    cdp?.close();
    if (child && child.exitCode === null) {
      child.kill();
    }
    await server.close();
    await cleanupUserDataDir(userDataDir);
  }
}

export async function verifyLaneUiChanges(input: {
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly lane: LaneId;
  readonly taskId: string;
  readonly diffPreview?: string;
  readonly logger: ShiftLogger;
  readonly loopTrace: BrainHandsLoopEntry[];
  readonly iteration?: number;
  readonly killSwitchPath?: string;
  readonly config?: BrowserVerifyConfig;
  readonly force?: boolean;
}): Promise<BrowserVerifyResult> {
  const screenshotDir = input.config?.screenshotDir
    ? path.resolve(input.repoRoot, input.config.screenshotDir)
    : path.join(input.repoRoot, 'reports', 'browser-verify');

  const result = await runBrowserVerify({
    worktreePath: input.worktreePath,
    lane: input.lane,
    taskId: input.taskId,
    diffPreview: input.diffPreview,
    screenshotDir,
    browserPath: input.config?.browserPath,
    timeoutMs: input.config?.timeoutMs,
    failOnConsoleError: input.config?.failOnConsoleError,
    viewport: input.config?.viewport,
    enabled: input.config?.enabled,
    force: input.force,
    killSwitchPath: input.killSwitchPath,
  });

  if (result.ran) {
    const level = result.passed ? 'info' : 'warn';
    input.logger[level]('browser_verify', result.detail, {
      lane: input.lane,
      taskId: input.taskId,
      data: {
        passed: result.passed,
        uiFilesChanged: result.uiFilesChanged,
        consoleErrors: result.consoleErrors.length,
        pageErrors: result.pageErrors.length,
        failedRequests: result.failedRequests.length,
        screenshotPath: result.screenshotPath,
      },
    });
  } else {
    input.logger.info('browser_verify_skipped', result.detail, {
      lane: input.lane,
      taskId: input.taskId,
      data: { reason: result.skippedReason },
    });
  }

  input.loopTrace.push({
    iteration: input.iteration ?? 1,
    phase: 'verify',
    timestamp: new Date().toISOString(),
    summary: result.ran
      ? result.detail
      : `browser_verify skipped (${result.skippedReason ?? 'n/a'}).`,
    detail: result.screenshotPath ?? (result.pageErrors[0] ?? result.consoleErrors[0]),
  });

  return result;
}
