import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type DeliveryConfig } from '../config.js';
import { isKillSwitchActive, setKillSwitch } from '../hooks/guardrails.js';
import {
  ALL_DELIVERY_CHANNELS,
  deliverMorningBriefing,
  getDeliveryChannelStatus,
  loadLatestDeliveryReceipts,
} from '../report/delivery.js';
import type { DeliveryChannel, FormalVerificationSummary, ShiftState } from '../types.js';
import {
  computeFormalVerificationSummary,
  getLatestStatePath,
  loadPersistedShift,
} from '../workflows/orchestrator.js';
import { LogStreamHub, matchesLogFilter, type DashboardLogLine, type LogFilter } from './log-stream.js';
import {
  ShiftRunManager,
  type RunProcessLauncher,
  type ShiftRunState,
} from './run-manager.js';
import {
  buildThreadDetail,
  isValidTaskId,
  steerTaskThread,
  validateSteerRequestBody,
  type WorkerDispatcher,
} from './thread-store.js';

export interface DashboardServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly repoRoot?: string;
  readonly checkpointDir?: string;
  readonly reportsDir?: string;
  readonly logPath?: string;
  readonly killSwitchPath?: string;
  readonly budgetUsd?: number;
  readonly deliveryConfig?: DeliveryConfig;
  readonly processLauncher?: RunProcessLauncher;
  readonly workerDispatcher?: WorkerDispatcher;
}

export interface DashboardHandle {
  readonly server: http.Server;
  readonly url: string;
  readonly broadcast: (state: ShiftState) => void;
  readonly close: () => Promise<void>;
}

interface DashboardContext {
  readonly repoRoot: string;
  readonly checkpointDir: string;
  readonly reportsDir: string;
  readonly killSwitchPath?: string;
  readonly budgetUsd?: number;
  readonly deliveryConfig?: DeliveryConfig;
  readonly logHub: LogStreamHub;
  readonly runManager: ShiftRunManager;
  readonly workerDispatcher?: WorkerDispatcher;
  readonly getServerUrl: () => string;
  readonly getState: () => ShiftState;
  readonly broadcast: (state: ShiftState) => void;
  readonly broadcastRun: (run: ShiftRunState) => void;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const MAX_BODY_BYTES = 16_384;
const VALID_DELIVERY_CHANNELS = new Set<string>(ALL_DELIVERY_CHANNELS);
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Content-Type-Options': 'nosniff',
};

function resolvePublicDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const localPublic = path.join(currentDir, 'public');
  if (fs.existsSync(localPublic)) {
    return localPublic;
  }
  return path.resolve(process.cwd(), 'src', 'dashboard', 'public');
}

function loadRepoConfig(repoRoot: string) {
  const configPath = path.join(repoRoot, 'nightshift.config.json');
  if (!fs.existsSync(configPath)) {
    return undefined;
  }
  try {
    return loadConfig(configPath);
  } catch {
    return undefined;
  }
}

function loadCurrentState(
  checkpointDir: string,
  getFallbackVerification: () => FormalVerificationSummary,
  killSwitchPath?: string,
  budgetUsd = 15,
): ShiftState {
  const latestPath = getLatestStatePath(checkpointDir);
  if (fs.existsSync(latestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(latestPath, 'utf8')) as ShiftState;
      return {
        ...parsed,
        formalVerification: parsed.formalVerification ?? getFallbackVerification(),
        killSwitchActive: isKillSwitchActive(killSwitchPath),
      };
    } catch {
      // Corrupt or partial latest-state.json — fall back to persisted shift bundle or idle state
    }
  }
  const bundle = loadPersistedShift(checkpointDir);
  if (bundle) {
    return {
      ...bundle.state,
      formalVerification: bundle.state.formalVerification ?? getFallbackVerification(),
      killSwitchActive: isKillSwitchActive(killSwitchPath),
    };
  }
  const now = new Date().toISOString();
  return {
    shiftId: 'idle-ready',
    mode: 'demo',
    startedAt: now,
    updatedAt: now,
    status: 'completed',
    completedSteps: [],
    skippedOnResumeSteps: [],
    tasks: [],
    hookInterceptions: [],
    crashRecoveryEvents: [],
    sonarBefore: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 0, qualityGate: 'OK' },
    sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 0, qualityGate: 'OK' },
    totalCostUsd: 0,
    budgetUsd,
    estimatedDevHoursSaved: 0,
    killSwitchActive: isKillSwitchActive(killSwitchPath),
    formalVerification: getFallbackVerification(),
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function writeSseEvent(res: ServerResponse, eventName: string, payload: unknown): boolean {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        fail(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      if (!settled) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (settled) return;
      if (chunks.length === 0) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(new Error('INVALID_JSON'));
          return;
        }
        settled = true;
        resolve(parsed as Record<string, unknown>);
      } catch {
        fail(new Error('INVALID_JSON'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function parseDeliverRequestBody(body: Record<string, unknown>): {
  readonly channels?: DeliveryChannel[];
  readonly dryRun: boolean;
} {
  let channels: DeliveryChannel[] | undefined;
  if (body.channels !== undefined) {
    if (!Array.isArray(body.channels)) {
      throw new Error('INVALID_CHANNELS');
    }
    const parsed: DeliveryChannel[] = [];
    for (const entry of body.channels) {
      if (typeof entry !== 'string' || !VALID_DELIVERY_CHANNELS.has(entry)) {
        throw new Error('INVALID_CHANNELS');
      }
      parsed.push(entry as DeliveryChannel);
    }
    channels = parsed;
  }
  return { channels, dryRun: body.dryRun === true };
}

function parseShiftMode(body: Record<string, unknown>): 'demo' | 'live' {
  if (body.mode === undefined) {
    return 'demo';
  }
  if (body.mode !== 'demo' && body.mode !== 'live') {
    throw new Error('INVALID_MODE');
  }
  return body.mode;
}

function parseLogFilter(params: URLSearchParams): LogFilter {
  const lane = params.get('lane')?.trim() || undefined;
  const taskId = params.get('taskId')?.trim() || undefined;
  const sinceRaw = params.get('sinceSeq');
  const limitRaw = params.get('limit') ?? params.get('tail');
  const sinceSeq = sinceRaw && Number.isFinite(Number(sinceRaw)) ? Math.max(0, Math.floor(Number(sinceRaw))) : undefined;
  const limitParsed = limitRaw && Number.isFinite(Number(limitRaw)) ? Math.floor(Number(limitRaw)) : 150;
  const limit = Math.min(Math.max(1, limitParsed), 400);
  return { lane, taskId, sinceSeq, limit };
}

const ERROR_STATUS_MAP: Record<string, { readonly status: number; readonly message: string; readonly ruleId?: string }> = {
  PAYLOAD_TOO_LARGE: { status: 413, message: 'Request body exceeds 16 KB limit.' },
  INVALID_JSON: { status: 400, message: 'Request body must be a valid JSON object.' },
  INVALID_CHANNELS: {
    status: 400,
    message: `Invalid channels list. Supported: ${ALL_DELIVERY_CHANNELS.join(', ')}.`,
  },
  INVALID_MODE: { status: 400, message: 'Invalid shift mode. Supported: demo, live.' },
  INVALID_INSTRUCTION: { status: 400, message: 'Instruction must be a non-empty string up to 2000 characters.' },
  INVALID_WORKER_MODE: { status: 400, message: 'Invalid workerMode. Supported: demo, live.' },
  KILL_SWITCH_ACTIVE: {
    status: 423,
    ruleId: 'KILL_SWITCH_ACTIVE',
    message: 'Kill switch is active — turn it off before launching shifts or steering workers.',
  },
  RUN_ALREADY_ACTIVE: { status: 409, message: 'Another shift run is already active.' },
};

function sendErrorResponse(res: ServerResponse, err: unknown, extra?: Record<string, unknown>): void {
  const code = err instanceof Error ? err.message : String(err);
  const mapped = ERROR_STATUS_MAP[code];
  if (mapped) {
    sendJson(res, mapped.status, {
      error: mapped.message,
      ...(mapped.ruleId ? { ruleId: mapped.ruleId } : {}),
      ...extra,
    });
    return;
  }
  sendJson(res, 500, { error: code });
}

function serveSafeStaticFile(urlPath: string, publicDir: string, res: ServerResponse): void {
  const relativePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolvedBase = path.resolve(publicDir);
  const candidate = path.resolve(resolvedBase, relativePath);
  const rel = path.relative(resolvedBase, candidate);

  if (rel.startsWith('..') || path.isAbsolute(rel)) {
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
  const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(candidate).pipe(res);
}

function handleShiftStart(req: IncomingMessage, res: ServerResponse, ctx: DashboardContext): void {
  void (async () => {
    try {
      const body = await readJsonBody(req);
      const mode = parseShiftMode(body);
      const run = ctx.runManager.start(mode);
      sendJson(res, 202, { run, killSwitchActive: isKillSwitchActive(ctx.killSwitchPath) });
    } catch (err) {
      sendErrorResponse(res, err, { activeRun: ctx.runManager.getStatus() });
    }
  })();
}

function handlePullThePlug(res: ServerResponse, ctx: DashboardContext): void {
  try {
    const run = ctx.runManager.start('pull-the-plug');
    sendJson(res, 202, { run, killSwitchActive: isKillSwitchActive(ctx.killSwitchPath) });
  } catch (err) {
    sendErrorResponse(res, err, { activeRun: ctx.runManager.getStatus() });
  }
}

function handleDeliver(req: IncomingMessage, res: ServerResponse, ctx: DashboardContext): void {
  void (async () => {
    try {
      const body = await readJsonBody(req);
      const { channels, dryRun } = parseDeliverRequestBody(body);
      const state = ctx.getState();
      const receipt = await deliverMorningBriefing(state, {
        config: ctx.deliveryConfig,
        channels,
        dryRun,
        outputDir: ctx.reportsDir,
        reportUrl: `${ctx.getServerUrl()}/report`,
      });
      sendJson(res, 200, {
        receipt,
        channels: getDeliveryChannelStatus(ctx.deliveryConfig),
      });
    } catch (err) {
      sendErrorResponse(res, err);
    }
  })();
}

function parseThreadRoute(urlPath: string): { readonly taskId: string; readonly action: 'detail' | 'steer' } | undefined {
  if (!urlPath.startsWith('/api/threads/')) {
    return undefined;
  }
  const remainder = urlPath.slice('/api/threads/'.length);
  const segments = remainder.split('/').filter((s) => s.length > 0);
  if (segments.length === 1) {
    return { taskId: segments[0], action: 'detail' };
  }
  if (segments.length === 2 && segments[1] === 'steer') {
    return { taskId: segments[0], action: 'steer' };
  }
  return undefined;
}

function safeDecodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function handleThreadDetail(res: ServerResponse, rawTaskId: string, ctx: DashboardContext): void {
  const taskId = safeDecodeSegment(rawTaskId);
  if (!taskId || !isValidTaskId(taskId)) {
    sendJson(res, 400, { error: 'Invalid taskId format.' });
    return;
  }
  const state = ctx.getState();
  const task = state.tasks.find((t) => t.taskId === taskId);
  if (!task) {
    sendJson(res, 404, { error: `Task thread "${taskId}" was not found in the current shift state.` });
    return;
  }
  const detail = buildThreadDetail(state, task, {
    repoRoot: ctx.repoRoot,
    checkpointDir: ctx.checkpointDir,
    logHub: ctx.logHub,
  });
  sendJson(res, 200, detail);
}

function handleThreadSteer(req: IncomingMessage, res: ServerResponse, rawTaskId: string, ctx: DashboardContext): void {
  const taskId = safeDecodeSegment(rawTaskId);
  if (!taskId || !isValidTaskId(taskId)) {
    sendJson(res, 400, { error: 'Invalid taskId format.' });
    return;
  }
  void (async () => {
    try {
      const body = await readJsonBody(req);
      const parsed = validateSteerRequestBody(body);
      const state = ctx.getState();
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) {
        sendJson(res, 404, { error: `Task thread "${taskId}" was not found in the current shift state.` });
        return;
      }
      if (parsed.dispatch && ctx.runManager.isRunning()) {
        sendJson(res, 409, {
          error: 'Cannot dispatch a scoped worker while a shift run is active. Queue the directive instead.',
        });
        return;
      }
      const outcome = await steerTaskThread({
        repoRoot: ctx.repoRoot,
        checkpointDir: ctx.checkpointDir,
        killSwitchPath: ctx.killSwitchPath,
        logHub: ctx.logHub,
        task,
        instruction: parsed.instruction,
        dispatch: parsed.dispatch,
        workerMode: parsed.workerMode ?? (state.mode === 'live' ? 'live' : 'demo'),
        dispatchWorker: ctx.workerDispatcher,
      });
      sendJson(res, outcome.statusCode, outcome.body);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  })();
}

function handleLogStream(
  req: IncomingMessage,
  res: ServerResponse,
  params: URLSearchParams,
  logHub: LogStreamHub,
  activeStreams: Set<ServerResponse>,
): void {
  const filter = parseLogFilter(params);
  res.writeHead(200, SSE_HEADERS);
  activeStreams.add(res);
  const snapshot = logHub.getRecent(filter);
  writeSseEvent(res, 'snapshot', { lines: snapshot });

  const unsubscribe = logHub.subscribe((entry: DashboardLogLine) => {
    if (matchesLogFilter(entry, { lane: filter.lane, taskId: filter.taskId })) {
      if (!writeSseEvent(res, 'log', entry)) {
        unsubscribe();
        activeStreams.delete(res);
      }
    }
  });

  const keepAlive = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(keepAlive);
      unsubscribe();
      activeStreams.delete(res);
    }
  }, 15_000);
  keepAlive.unref();

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    activeStreams.delete(res);
  });
}

function handleStateStream(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: DashboardContext,
  sseClients: Set<ServerResponse>,
): void {
  res.writeHead(200, SSE_HEADERS);
  sseClients.add(res);
  writeSseEvent(res, 'state', ctx.getState());
  writeSseEvent(res, 'run', ctx.runManager.getStatus());

  const unsubscribeLogs = ctx.logHub.subscribe((entry) => {
    if (!writeSseEvent(res, 'log', entry)) {
      unsubscribeLogs();
      sseClients.delete(res);
    }
  });

  req.on('close', () => {
    unsubscribeLogs();
    sseClients.delete(res);
  });
}

function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: DashboardContext,
  publicDir: string,
  sseClients: Set<ServerResponse>,
  logSseClients: Set<ServerResponse>,
): void {
  const method = req.method ?? 'GET';
  const parsedUrl = new URL(req.url ?? '/', ctx.getServerUrl());
  const urlPath = parsedUrl.pathname;

  if (method === 'GET' && urlPath === '/api/state') {
    sendJson(res, 200, ctx.getState());
    return;
  }
  if (method === 'GET' && urlPath === '/api/proofs') {
    sendJson(res, 200, computeFormalVerificationSummary(ctx.repoRoot));
    return;
  }
  if (method === 'GET' && urlPath === '/api/events') {
    handleStateStream(req, res, ctx, sseClients);
    return;
  }
  if (method === 'GET' && urlPath === '/api/stream/logs') {
    handleLogStream(req, res, parsedUrl.searchParams, ctx.logHub, logSseClients);
    return;
  }
  if (method === 'GET' && urlPath === '/api/logs') {
    sendJson(res, 200, { lines: ctx.logHub.getRecent(parseLogFilter(parsedUrl.searchParams)) });
    return;
  }
  if (method === 'GET' && urlPath === '/api/shifts/status') {
    sendJson(res, 200, {
      run: ctx.runManager.getStatus(),
      killSwitchActive: isKillSwitchActive(ctx.killSwitchPath),
    });
    return;
  }
  if (method === 'POST' && urlPath === '/api/shifts/start') {
    handleShiftStart(req, res, ctx);
    return;
  }
  if (method === 'POST' && urlPath === '/api/shifts/pull-the-plug') {
    handlePullThePlug(res, ctx);
    return;
  }
  if (method === 'POST' && urlPath === '/api/kill-switch') {
    const nextActive = !isKillSwitchActive(ctx.killSwitchPath);
    setKillSwitch(nextActive, 'Toggled via Columbia Fleet Dashboard', ctx.killSwitchPath);
    if (nextActive) {
      ctx.runManager.haltActiveRun('Kill switch activated via dashboard');
    }
    const nextState = ctx.getState();
    ctx.broadcast(nextState);
    ctx.broadcastRun(ctx.runManager.getStatus());
    sendJson(res, 200, {
      killSwitchActive: nextActive,
      state: nextState,
      run: ctx.runManager.getStatus(),
    });
    return;
  }
  if (method === 'GET' && urlPath === '/api/delivery') {
    sendJson(res, 200, {
      channels: getDeliveryChannelStatus(ctx.deliveryConfig),
      latestReceipt: loadLatestDeliveryReceipts(ctx.reportsDir) ?? null,
    });
    return;
  }
  if (method === 'POST' && urlPath === '/api/deliver') {
    handleDeliver(req, res, ctx);
    return;
  }

  const threadRoute = parseThreadRoute(urlPath);
  if (threadRoute) {
    if (method === 'GET' && threadRoute.action === 'detail') {
      handleThreadDetail(res, threadRoute.taskId, ctx);
      return;
    }
    if (method === 'POST' && threadRoute.action === 'steer') {
      handleThreadSteer(req, res, threadRoute.taskId, ctx);
      return;
    }
    sendJson(res, 405, { error: 'Method not allowed for thread endpoint.' });
    return;
  }

  if (method === 'GET' && urlPath === '/report') {
    const reportFile = path.join(ctx.reportsDir, 'morning-briefing.html');
    if (!fs.existsSync(reportFile)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Morning Briefing not generated yet. Run `npm run demo` or `npm run report` first.');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(reportFile).pipe(res);
    return;
  }

  serveSafeStaticFile(urlPath, publicDir, res);
}

export async function startDashboardServer(options: DashboardServerOptions = {}): Promise<DashboardHandle> {
  const port = options.port ?? Number(process.env.DASHBOARD_PORT ?? 4310);
  const host = options.host ?? '127.0.0.1';
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const repoConfig = loadRepoConfig(repoRoot);
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, '.omega', 'checkpoints'));
  const reportsDir = path.resolve(options.reportsDir ?? path.join(repoRoot, 'reports'));
  const logPath = path.resolve(
    options.logPath ?? path.join(repoRoot, repoConfig?.reporting?.logFile ?? path.join('runs', 'night-shift.log')),
  );
  const deliveryConfig = options.deliveryConfig ?? repoConfig?.reporting?.delivery;
  const publicDir = resolvePublicDir();
  const sseClients = new Set<ServerResponse>();
  const logSseClients = new Set<ServerResponse>();
  let cachedVerification: FormalVerificationSummary | undefined;
  let serverUrl = `http://${host}:${port}`;

  const getFallbackVerification = (): FormalVerificationSummary => {
    cachedVerification ??= computeFormalVerificationSummary(repoRoot);
    return cachedVerification;
  };

  const broadcastEvent = (eventName: string, data: unknown): void => {
    for (const client of sseClients) {
      if (!writeSseEvent(client, eventName, data)) {
        sseClients.delete(client);
      }
    }
  };

  const broadcast = (state: ShiftState): void => {
    broadcastEvent('state', state);
  };

  const broadcastRun = (run: ShiftRunState): void => {
    broadcastEvent('run', run);
  };

  const logHub = new LogStreamHub(400);
  logHub.attachLogFile(logPath, 120);

  const runManager = new ShiftRunManager({
    repoRoot,
    killSwitchPath: options.killSwitchPath,
    logHub,
    launcher: options.processLauncher,
    onStatusChange: (run) => {
      broadcastRun(run);
      if (run.status !== 'running') {
        logHub.pollLogFile();
        broadcast(loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath, options.budgetUsd));
      }
    },
  });

  const ctx: DashboardContext = {
    repoRoot,
    checkpointDir,
    reportsDir,
    killSwitchPath: options.killSwitchPath,
    budgetUsd: options.budgetUsd,
    deliveryConfig,
    logHub,
    runManager,
    workerDispatcher: options.workerDispatcher,
    getServerUrl: () => serverUrl,
    getState: () => loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath, options.budgetUsd),
    broadcast,
    broadcastRun,
  };

  const server = http.createServer((req, res) => {
    routeRequest(req, res, ctx, publicDir, sseClients, logSseClients);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}`;
  serverUrl = url;

  const pollTimer = setInterval(() => {
    logHub.pollLogFile();
    if (sseClients.size > 0) {
      broadcast(ctx.getState());
    }
  }, 2000);
  pollTimer.unref();

  return {
    server,
    url,
    broadcast,
    async close() {
      clearInterval(pollTimer);
      runManager.dispose();
      for (const client of sseClients) {
        client.end();
      }
      for (const client of logSseClients) {
        client.end();
      }
      sseClients.clear();
      logSseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
