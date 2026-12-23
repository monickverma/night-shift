import fs from 'node:fs';
import path from 'node:path';
import type { QualityGateStatus, SonarMetricsSnapshot } from '../types.js';

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'INFO';
  readonly type: 'BUG' | 'VULNERABILITY' | 'SECURITY_HOTSPOT' | 'CODE_SMELL';
  readonly component: string;
  readonly line: number;
  readonly message: string;
}

export interface SonarQualityGateResult {
  readonly status: QualityGateStatus;
  readonly source: 'sonarcloud-api' | 'local-analyzer';
  readonly projectKey: string;
  readonly conditions: readonly {
    readonly metricKey: string;
    readonly status: string;
    readonly actualValue: string;
  }[];
}

export interface SonarClientConfig {
  readonly hostUrl?: string;
  readonly token?: string;
  readonly projectKey?: string;
  readonly organization?: string;
  readonly timeoutMs?: number;
  readonly publicProject?: boolean;
}

interface SonarApiIssuesResponse {
  readonly paging?: {
    readonly pageIndex: number;
    readonly pageSize: number;
    readonly total: number;
  };
  readonly issues?: readonly {
    readonly key: string;
    readonly rule: string;
    readonly severity: SonarIssue['severity'];
    readonly type: SonarIssue['type'];
    readonly component: string;
    readonly line?: number;
    readonly message: string;
  }[];
}

interface SonarApiGateResponse {
  readonly projectStatus?: {
    readonly status: QualityGateStatus;
    readonly conditions?: readonly {
      readonly metricKey: string;
      readonly status: string;
      readonly actualValue: string;
    }[];
  };
}

interface SonarApiMeasuresResponse {
  readonly component?: {
    readonly measures?: readonly {
      readonly metric: string;
      readonly value?: string;
    }[];
  };
}

function buildAuthHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token.trim().length > 0) {
    headers.Authorization = `Basic ${Buffer.from(`${token}:`).toString('base64')}`;
  }
  return headers;
}

function collectSourceFiles(targetDir: string): string[] {
  if (!fs.existsSync(targetDir)) {
    return [];
  }
  const results: string[] = [];
  const entries = fs.readdirSync(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    if (['node_modules', 'dist', '.git', '.nightshift', '.omega', 'coverage'].includes(entry.name)) {
      continue;
    }
    const fullPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

function scanFileForStaticIssues(filePath: string, rootDir: string): SonarIssue[] {
  const rel = path.relative(rootDir, filePath).replaceAll('\\', '/');
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const found: SonarIssue[] = [];

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (/\beval\s*\(/.test(line) || /\bnew\s+Function\s*\(/.test(line)) {
      found.push({
        key: `${rel}:${lineNo}:S1523`,
        rule: 'typescript:S1523',
        severity: 'CRITICAL',
        type: 'SECURITY_HOTSPOT',
        component: rel,
        line: lineNo,
        message: 'Dynamic code execution (eval/Function) creates an injection hotspot.',
      });
    }
    if (/\bcreateHash\(\s*['"]md5['"]\s*\)/i.test(line)) {
      found.push({
        key: `${rel}:${lineNo}:S4790`,
        rule: 'typescript:S4790',
        severity: 'CRITICAL',
        type: 'VULNERABILITY',
        component: rel,
        line: lineNo,
        message: 'Weak cryptographic hash (MD5) detected; migrate to SHA-256 or scrypt.',
      });
    }
    if (/(?<![=!])==(?!=)/.test(line)) {
      found.push({
        key: `${rel}:${lineNo}:S1440`,
        rule: 'typescript:S1440',
        severity: 'MAJOR',
        type: 'CODE_SMELL',
        component: rel,
        line: lineNo,
        message: 'Use strict equality (===) instead of loose equality (==).',
      });
    }
    if (/TODO:|FIXME:/.test(line) && !line.includes('SONAR_IGNORE')) {
      found.push({
        key: `${rel}:${lineNo}:S1135`,
        rule: 'typescript:S1135',
        severity: 'MINOR',
        type: 'CODE_SMELL',
        component: rel,
        line: lineNo,
        message: 'Complete or track this TODO/FIXME comment before shipping.',
      });
    }
  });

  return found;
}

export function scanLocalSonarIssues(targetDir: string): SonarIssue[] {
  const files = collectSourceFiles(path.resolve(targetDir));
  const issues: SonarIssue[] = [];
  for (const file of files) {
    issues.push(...scanFileForStaticIssues(file, path.resolve(targetDir)));
  }
  return issues;
}

export function summarizeSonarMetrics(
  issues: readonly SonarIssue[],
  coveragePercent: number,
): SonarMetricsSnapshot {
  let bugs = 0;
  let vulnerabilities = 0;
  let securityHotspots = 0;
  let codeSmells = 0;

  for (const issue of issues) {
    if (issue.type === 'BUG') bugs += 1;
    else if (issue.type === 'VULNERABILITY') vulnerabilities += 1;
    else if (issue.type === 'SECURITY_HOTSPOT') securityHotspots += 1;
    else codeSmells += 1;
  }

  const safeCoverage = Number.isFinite(coveragePercent)
    ? Math.min(100, Math.max(0, Number(coveragePercent.toFixed(2))))
    : 0;

  const hasBlockerOrCritical = issues.some(
    (issue) => issue.severity === 'BLOCKER' || issue.severity === 'CRITICAL',
  );
  const qualityGate: QualityGateStatus =
    hasBlockerOrCritical || bugs > 0 || vulnerabilities > 0 || securityHotspots > 0 || safeCoverage < 80
      ? 'ERROR'
      : 'OK';

  return {
    bugs,
    vulnerabilities,
    securityHotspots,
    codeSmells,
    coveragePercent: safeCoverage,
    qualityGate,
  };
}

const DEFAULT_SONAR_TIMEOUT_MS = 25_000;
const SONAR_MAX_RETRIES = 3;
const SONAR_RETRY_BASE_MS = 500;
const SONAR_ISSUES_PAGE_SIZE = 100;
const SONAR_ISSUES_MAX_PAGES = 10;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(err.message);
}

async function delayMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class SonarClient {
  private readonly hostUrl: string;
  private readonly token: string;
  private readonly projectKey: string;
  private readonly organization: string;
  private readonly timeoutMs: number;
  private readonly publicProject: boolean;

  constructor(config: SonarClientConfig = {}) {
    this.hostUrl = (config.hostUrl ?? process.env.SONAR_HOST_URL ?? 'https://sonarcloud.io').replace(/\/$/, '');
    this.token = config.token ?? process.env.SONAR_TOKEN ?? '';
    this.projectKey = config.projectKey ?? process.env.SONAR_PROJECT_KEY ?? 'monickverma_night-shift';
    this.organization = config.organization ?? process.env.SONAR_ORGANIZATION ?? 'monickverma';
    this.timeoutMs = config.timeoutMs ?? DEFAULT_SONAR_TIMEOUT_MS;
    this.publicProject = config.publicProject ?? false;
  }

  hasLiveCredentials(): boolean {
    return this.token.trim().length > 0;
  }

  hasCloudAccess(): boolean {
    return this.hasLiveCredentials() || this.publicProject;
  }

  getProjectKey(): string {
    return this.projectKey;
  }

  private async fetchJson<T>(url: URL, label: string): Promise<T> {
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= SONAR_MAX_RETRIES; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, {
          headers: buildAuthHeaders(this.token),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        lastError =
          name === 'TimeoutError' || name === 'AbortError'
            ? new Error(`SonarQube API ${label} request timed out after ${this.timeoutMs}ms`)
            : new Error(
                `SonarQube API ${label} request failed: ${err instanceof Error ? err.message : String(err)}`,
              );
        if (attempt < SONAR_MAX_RETRIES && isRetryableNetworkError(err)) {
          await delayMs(SONAR_RETRY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        throw lastError;
      }
      if (!response.ok) {
        lastError = new Error(`SonarQube API ${label} request failed with HTTP ${response.status}`);
        if (attempt < SONAR_MAX_RETRIES && RETRYABLE_HTTP_STATUSES.has(response.status)) {
          await delayMs(SONAR_RETRY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        throw lastError;
      }
      return (await response.json()) as T;
    }
    throw lastError ?? new Error(`SonarQube API ${label} request failed after ${SONAR_MAX_RETRIES} attempts`);
  }

  private async fetchIssuesPage(page: number): Promise<SonarApiIssuesResponse> {
    const url = new URL(`${this.hostUrl}/api/issues/search`);
    url.searchParams.set('componentKeys', this.projectKey);
    if (this.hasLiveCredentials() && this.organization) {
      url.searchParams.set('organization', this.organization);
    }
    url.searchParams.set('resolved', 'false');
    url.searchParams.set('ps', String(SONAR_ISSUES_PAGE_SIZE));
    url.searchParams.set('p', String(page));
    return this.fetchJson<SonarApiIssuesResponse>(url, 'issues');
  }

  async fetchIssues(targetDir?: string): Promise<SonarIssue[]> {
    if (!this.hasCloudAccess()) {
      return targetDir ? scanLocalSonarIssues(targetDir) : [];
    }

    const collected: SonarIssue[] = [];
    for (let page = 1; page <= SONAR_ISSUES_MAX_PAGES; page += 1) {
      const payload = await this.fetchIssuesPage(page);
      const rawItems = payload.issues ?? [];
      for (const item of rawItems) {
        collected.push({
          key: item.key,
          rule: item.rule,
          severity: item.severity,
          type: item.type,
          component: item.component,
          line: item.line ?? 1,
          message: item.message,
        });
      }
      const total = payload.paging?.total ?? collected.length;
      if (rawItems.length === 0 || collected.length >= total) {
        break;
      }
    }
    return collected;
  }

  async fetchMetrics(qualityGate?: QualityGateStatus): Promise<SonarMetricsSnapshot> {
    const url = new URL(`${this.hostUrl}/api/measures/component`);
    url.searchParams.set('component', this.projectKey);
    url.searchParams.set(
      'metricKeys',
      'coverage,bugs,vulnerabilities,security_hotspots,code_smells',
    );
    const payload = await this.fetchJson<SonarApiMeasuresResponse>(url, 'measures');
    const byKey = new Map<string, number>();
    for (const m of payload.component?.measures ?? []) {
      const parsed = Number.parseFloat(m.value ?? '');
      if (Number.isFinite(parsed)) byKey.set(m.metric, parsed);
    }
    const coveragePercent = byKey.has('coverage')
      ? Math.min(100, Math.max(0, Number(byKey.get('coverage')!.toFixed(2))))
      : 0;
    const bugs = byKey.get('bugs') ?? 0;
    const vulnerabilities = byKey.get('vulnerabilities') ?? 0;
    const securityHotspots = byKey.get('security_hotspots') ?? 0;
    const codeSmells = byKey.get('code_smells') ?? 0;
    const resolvedGate: QualityGateStatus =
      qualityGate ??
      (bugs === 0 && vulnerabilities === 0 && securityHotspots === 0 && coveragePercent >= 80
        ? 'OK'
        : 'ERROR');
    return {
      bugs,
      vulnerabilities,
      securityHotspots,
      codeSmells,
      coveragePercent,
      qualityGate: resolvedGate,
    };
  }

  async fetchQualityGate(targetDir?: string, coveragePercent = 85): Promise<SonarQualityGateResult> {
    if (!this.hasCloudAccess()) {
      const localIssues = targetDir ? scanLocalSonarIssues(targetDir) : [];
      const snapshot = summarizeSonarMetrics(localIssues, coveragePercent);
      return {
        status: snapshot.qualityGate,
        source: 'local-analyzer',
        projectKey: this.projectKey,
        conditions: [
          { metricKey: 'vulnerabilities', status: snapshot.vulnerabilities === 0 ? 'OK' : 'ERROR', actualValue: String(snapshot.vulnerabilities) },
          { metricKey: 'security_hotspots', status: snapshot.securityHotspots === 0 ? 'OK' : 'ERROR', actualValue: String(snapshot.securityHotspots) },
          { metricKey: 'coverage', status: snapshot.coveragePercent >= 80 ? 'OK' : 'ERROR', actualValue: `${snapshot.coveragePercent}%` },
        ],
      };
    }

    const url = new URL(`${this.hostUrl}/api/qualitygates/project_status`);
    url.searchParams.set('projectKey', this.projectKey);

    const payload = await this.fetchJson<SonarApiGateResponse>(url, 'quality gate');
    return {
      status: payload.projectStatus?.status ?? 'ERROR',
      source: 'sonarcloud-api',
      projectKey: this.projectKey,
      conditions: payload.projectStatus?.conditions ?? [],
    };
  }
}
