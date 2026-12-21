import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isKillSwitchActive, setKillSwitch } from '../hooks/guardrails.js';
import type { FormalVerificationSummary, ShiftState } from '../types.js';
import {
  computeFormalVerificationSummary,
  getLatestStatePath,
  loadPersistedShift,
} from '../workflows/orchestrator.js';

export interface DashboardServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly repoRoot?: string;
  readonly checkpointDir?: string;
  readonly reportsDir?: string;
  readonly killSwitchPath?: string;
}

export interface DashboardHandle {
  readonly server: http.Server;
  readonly url: string;
  readonly broadcast: (state: ShiftState) => void;
  readonly close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function resolvePublicDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const localPublic = path.join(currentDir, 'public');
  if (fs.existsSync(localPublic)) {
    return localPublic;
  }
  return path.resolve(process.cwd(), 'src', 'dashboard', 'public');
}

function loadCurrentState(
  checkpointDir: string,
  getFallbackVerification: () => FormalVerificationSummary,
  killSwitchPath?: string,
): ShiftState {
  const latestPath = getLatestStatePath(checkpointDir);
  if (fs.existsSync(latestPath)) {
    const parsed = JSON.parse(fs.readFileSync(latestPath, 'utf8')) as ShiftState;
    return {
      ...parsed,
      formalVerification: parsed.formalVerification ?? getFallbackVerification(),
      killSwitchActive: isKillSwitchActive(killSwitchPath),
    };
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
    budgetUsd: 15,
    estimatedDevHoursSaved: 0,
    killSwitchActive: isKillSwitchActive(killSwitchPath),
    formalVerification: getFallbackVerification(),
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function serveSafeStaticFile(reqUrl: string, publicDir: string, res: ServerResponse): void {
  const cleanPath = reqUrl.split('?')[0] ?? '/';
  const relativePath = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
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
  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(candidate).pipe(res);
}

export async function startDashboardServer(options: DashboardServerOptions = {}): Promise<DashboardHandle> {
  const port = options.port ?? Number(process.env.DASHBOARD_PORT ?? 4310);
  const host = options.host ?? '127.0.0.1';
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, '.omega', 'checkpoints'));
  const reportsDir = path.resolve(options.reportsDir ?? path.join(repoRoot, 'reports'));
  const publicDir = resolvePublicDir();
  const sseClients = new Set<ServerResponse>();
  let cachedVerification: FormalVerificationSummary | undefined;

  const getFallbackVerification = (): FormalVerificationSummary => {
    cachedVerification ??= computeFormalVerificationSummary(repoRoot);
    return cachedVerification;
  };

  const broadcast = (state: ShiftState): void => {
    const payload = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const client of sseClients) {
      client.write(payload);
    }
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const method = req.method ?? 'GET';

    if (method === 'GET' && urlPath === '/api/state') {
      sendJson(res, 200, loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath));
      return;
    }

    if (method === 'GET' && urlPath === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write(
        `event: state\ndata: ${JSON.stringify(loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath))}\n\n`,
      );
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'POST' && urlPath === '/api/kill-switch') {
      const nextActive = !isKillSwitchActive(options.killSwitchPath);
      setKillSwitch(nextActive, 'Toggled via Columbia Fleet Dashboard', options.killSwitchPath);
      const nextState = loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath);
      broadcast(nextState);
      sendJson(res, 200, { killSwitchActive: nextActive, state: nextState });
      return;
    }

    if (method === 'GET' && urlPath === '/report') {
      const reportFile = path.join(reportsDir, 'morning-briefing.html');
      if (!fs.existsSync(reportFile)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Morning Briefing not generated yet. Run `npm run demo` or `npm run report` first.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(reportFile).pipe(res);
      return;
    }

    serveSafeStaticFile(req.url ?? '/', publicDir, res);
  };

  const server = http.createServer(handleRequest);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}`;

  const pollTimer = setInterval(() => {
    if (sseClients.size > 0) {
      broadcast(loadCurrentState(checkpointDir, getFallbackVerification, options.killSwitchPath));
    }
  }, 2500);
  pollTimer.unref();

  return {
    server,
    url,
    broadcast,
    async close() {
      clearInterval(pollTimer);
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
