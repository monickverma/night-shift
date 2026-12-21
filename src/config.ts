import fs from 'node:fs';
import path from 'node:path';

export interface ScheduleConfig {
  readonly cron: string;
  readonly timezone: string;
  readonly maxShiftDurationMs: number;
}

export interface AuthorityConfig {
  readonly targetBranchPrefix: string;
  readonly openDraftPrOnly: boolean;
  readonly allowAutoMerge: boolean;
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

export interface ReportingConfig {
  readonly logFile: string;
  readonly outputDir: string;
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
  readonly reporting: ReportingConfig;
}

export function validateConfig(raw: unknown): NightShiftConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid nightshift.config.json: expected an object.');
  }
  const candidate = raw as Partial<NightShiftConfig>;
  if (!candidate.projectName || !candidate.authority || !candidate.lanes) {
    throw new Error('Invalid nightshift.config.json: missing projectName, authority, or lanes.');
  }
  if (candidate.authority.allowAutoMerge) {
    throw new Error('Safety violation: allowAutoMerge must be false in nightshift.config.json.');
  }
  if (!candidate.authority.openDraftPrOnly) {
    throw new Error('Safety violation: openDraftPrOnly must be true in nightshift.config.json.');
  }
  if (!candidate.authority.targetBranchPrefix.startsWith('nightshift/')) {
    throw new Error('Safety violation: targetBranchPrefix must start with "nightshift/".');
  }
  return candidate as NightShiftConfig;
}

export function loadConfig(configPath?: string): NightShiftConfig {
  const resolved = path.resolve(configPath ?? path.join(process.cwd(), 'nightshift.config.json'));
  const raw = fs.readFileSync(resolved, 'utf8');
  return validateConfig(JSON.parse(raw));
}
