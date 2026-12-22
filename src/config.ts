import fs from 'node:fs';
import path from 'node:path';
import { chatCompletionsModel, type ModelProvider } from '@future-agi/omega-core';
import type { ExecutionMode } from './types.js';

export interface ScheduleConfig {
  readonly cron: string;
  readonly timezone: string;
  readonly maxShiftDurationMs: number;
}

export interface AuthorityConfig {
  readonly targetBranchPrefix: string;
  readonly openDraftPrOnly: boolean;
  readonly allowAutoMerge: boolean;
  readonly executionMode?: ExecutionMode;
  readonly maxConcurrentLanes: number;
  readonly maxIterationsPerTask: number;
  readonly maxBudgetUsd: number;
  readonly killSwitchPath: string;
  readonly checkpointDir: string;
  readonly worktreeRoot: string;
}

export interface LanesConfig {
  readonly 'sonar-remediation': {
    readonly enabled: boolean;
    readonly maxTasksPerShift: number;
    readonly severities: readonly string[];
  };
  readonly 'flaky-coverage': {
    readonly enabled: boolean;
    readonly maxTasksPerShift: number;
    readonly stressRuns: number;
    readonly minCoveragePercent: number;
  };
  readonly 'dep-cve-upgrade': {
    readonly enabled: boolean;
    readonly maxTasksPerShift: number;
    readonly onePackagePerBranch: boolean;
  };
  readonly 'issue-to-pr': {
    readonly enabled: boolean;
    readonly maxTasksPerShift: number;
    readonly labels: readonly string[];
    readonly requireFailingReproTest: boolean;
  };
}

export interface HooksConfig {
  readonly blockDestructiveFs: boolean;
  readonly blockMainPush: boolean;
  readonly blockSecretAccess: boolean;
  readonly blockDbDestroy: boolean;
  readonly enforceWorktreeConfinement: boolean;
}

export interface TirionConfig {
  readonly command: string;
  readonly timeoutMs: number;
  readonly stripParentSecrets: boolean;
}

export interface SonarConfig {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly organization: string;
  readonly requireQualityGateOk: boolean;
}

export interface DashboardConfig {
  readonly port: number;
  readonly host: string;
}

export interface SlackDeliveryConfig {
  readonly enabled: boolean;
  readonly username?: string;
}

export interface DiscordDeliveryConfig {
  readonly enabled: boolean;
  readonly username?: string;
}

export type EmailProviderMode = 'auto' | 'smtp' | 'resend';

export interface EmailDeliveryConfig {
  readonly enabled: boolean;
  readonly provider?: EmailProviderMode;
  readonly from?: string;
  readonly subjectPrefix?: string;
  readonly smtpPort?: number;
  readonly smtpSecure?: boolean;
}

export interface DeliveryConfig {
  readonly enabled: boolean;
  readonly autoSendOnShiftComplete?: boolean;
  readonly dashboardBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly slack?: SlackDeliveryConfig;
  readonly discord?: DiscordDeliveryConfig;
  readonly email?: EmailDeliveryConfig;
}

export interface ReportingConfig {
  readonly logFile: string;
  readonly outputDir: string;
  readonly delivery?: DeliveryConfig;
}

export interface BrowserVerifyConfig {
  readonly enabled: boolean;
  readonly browserPath?: string;
  readonly screenshotDir?: string;
  readonly timeoutMs?: number;
  readonly failOnConsoleError?: boolean;
  readonly viewport?: {
    readonly width: number;
    readonly height: number;
  };
}

export interface NightShiftConfig {
  readonly projectName: string;
  readonly schedule: ScheduleConfig;
  readonly authority: AuthorityConfig;
  readonly lanes: LanesConfig;
  readonly hooks: HooksConfig;
  readonly tirion: TirionConfig;
  readonly sonar: SonarConfig;
  readonly dashboard: DashboardConfig;
  readonly browserVerify?: BrowserVerifyConfig;
  readonly reporting: ReportingConfig;
}

const VALID_EXECUTION_MODES = new Set<string>(['parallel', 'sequential']);

function validateAuthority(authority: Partial<AuthorityConfig>): void {
  if (authority.allowAutoMerge) {
    throw new Error('Safety violation: allowAutoMerge must be false in nightshift.config.json.');
  }
  if (!authority.openDraftPrOnly) {
    throw new Error('Safety violation: openDraftPrOnly must be true in nightshift.config.json.');
  }
  if (
    authority.executionMode !== undefined &&
    !VALID_EXECUTION_MODES.has(authority.executionMode)
  ) {
    throw new Error('Safety violation: executionMode must be "parallel" or "sequential".');
  }
  if (
    authority.maxConcurrentLanes !== undefined &&
    (typeof authority.maxConcurrentLanes !== 'number' ||
      !Number.isInteger(authority.maxConcurrentLanes) ||
      authority.maxConcurrentLanes < 1)
  ) {
    throw new Error('Safety violation: maxConcurrentLanes must be a positive integer.');
  }
  if (
    typeof authority.targetBranchPrefix !== 'string' ||
    !authority.targetBranchPrefix.startsWith('nightshift/')
  ) {
    throw new Error('Safety violation: targetBranchPrefix must start with "nightshift/".');
  }
  if (
    typeof authority.maxBudgetUsd !== 'number' ||
    !Number.isFinite(authority.maxBudgetUsd) ||
    authority.maxBudgetUsd <= 0
  ) {
    throw new Error('Safety violation: maxBudgetUsd must be a positive finite number.');
  }
  if (
    typeof authority.maxIterationsPerTask !== 'number' ||
    !Number.isInteger(authority.maxIterationsPerTask) ||
    authority.maxIterationsPerTask < 1
  ) {
    throw new Error('Safety violation: maxIterationsPerTask must be a positive integer.');
  }
}

const VALID_EMAIL_PROVIDERS = new Set<string>(['auto', 'smtp', 'resend']);

function validateDelivery(delivery?: DeliveryConfig): void {
  if (!delivery) {
    return;
  }
  if (
    delivery.timeoutMs !== undefined &&
    (typeof delivery.timeoutMs !== 'number' || !Number.isFinite(delivery.timeoutMs) || delivery.timeoutMs <= 0)
  ) {
    throw new Error('Invalid reporting.delivery.timeoutMs: must be a positive finite number.');
  }
  const email = delivery.email;
  if (!email) {
    return;
  }
  if (
    email.smtpPort !== undefined &&
    (typeof email.smtpPort !== 'number' ||
      !Number.isInteger(email.smtpPort) ||
      email.smtpPort < 1 ||
      email.smtpPort > 65535)
  ) {
    throw new Error('Invalid reporting.delivery.email.smtpPort: must be an integer between 1 and 65535.');
  }
  if (email.provider !== undefined && !VALID_EMAIL_PROVIDERS.has(email.provider)) {
    throw new Error('Invalid reporting.delivery.email.provider: must be "auto", "smtp", or "resend".');
  }
}

function validateBrowserVerify(browserVerify?: BrowserVerifyConfig): void {
  if (!browserVerify) {
    return;
  }
  if (
    browserVerify.timeoutMs !== undefined &&
    (typeof browserVerify.timeoutMs !== 'number' ||
      !Number.isFinite(browserVerify.timeoutMs) ||
      browserVerify.timeoutMs <= 0)
  ) {
    throw new Error('Invalid browserVerify.timeoutMs: must be a positive finite number.');
  }
  if (browserVerify.viewport) {
    const { width, height } = browserVerify.viewport;
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new Error('Invalid browserVerify.viewport: width and height must be positive integers.');
    }
  }
}

export function validateConfig(raw: unknown): NightShiftConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid nightshift.config.json: expected an object.');
  }
  const candidate = raw as Partial<NightShiftConfig>;
  if (!candidate.projectName || !candidate.authority || !candidate.lanes) {
    throw new Error('Invalid nightshift.config.json: missing projectName, authority, or lanes.');
  }
  validateAuthority(candidate.authority);
  validateBrowserVerify(candidate.browserVerify);
  validateDelivery(candidate.reporting?.delivery);
  return candidate as NightShiftConfig;
}

export function loadConfig(configPath?: string): NightShiftConfig {
  const resolved = path.resolve(configPath ?? path.join(process.cwd(), 'nightshift.config.json'));
  const raw = fs.readFileSync(resolved, 'utf8');
  return validateConfig(JSON.parse(raw));
}

export function loadDotEnv(envPath?: string): number {
  const target = path.resolve(envPath ?? path.join(process.cwd(), '.env'));
  if (!fs.existsSync(target)) {
    return 0;
  }
  const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
  let loaded = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
      loaded += 1;
    }
  }
  return loaded;
}

export function resolveLiveModelProvider(mode: 'live' | 'demo'): {
  readonly modelId: string;
  readonly providers: readonly ModelProvider[];
} {
  if (mode !== 'live') {
    return { modelId: 'echo', providers: [] };
  }
  if (process.env.GEMINI_API_KEY) {
    const model = process.env.OMEGA_LIVE_MODEL ?? 'gemini-2.5-flash';
    return {
      modelId: 'live-llm',
      providers: [
        chatCompletionsModel({
          id: 'live-llm',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: process.env.GEMINI_API_KEY,
          model,
        }),
      ],
    };
  }
  if (process.env.OPENROUTER_API_KEY) {
    const model = process.env.OMEGA_LIVE_MODEL ?? 'google/gemini-2.5-flash';
    return {
      modelId: 'live-llm',
      providers: [
        chatCompletionsModel({
          id: 'live-llm',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: process.env.OPENROUTER_API_KEY,
          model,
        }),
      ],
    };
  }
  if (process.env.OPENAI_API_KEY) {
    const model = process.env.OMEGA_LIVE_MODEL ?? 'gpt-4.1-mini';
    return {
      modelId: 'live-llm',
      providers: [
        chatCompletionsModel({
          id: 'live-llm',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: process.env.OPENAI_API_KEY,
          model,
        }),
      ],
    };
  }
  return { modelId: 'echo', providers: [] };
}
