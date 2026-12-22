export type LaneId =
  | 'sonar-remediation'
  | 'flaky-coverage'
  | 'dep-cve-upgrade'
  | 'issue-to-pr';

export type ExecutionMode = 'parallel' | 'sequential';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'verifying'
  | 'passed'
  | 'blocked_hook'
  | 'needs_human'
  | 'skipped'
  | 'failed';

export type QualityGateStatus = 'OK' | 'WARN' | 'ERROR';

export type DeliveryChannel = 'slack' | 'discord' | 'email';

export type DeliveryStatus = 'sent' | 'skipped' | 'dry_run' | 'failed';

export interface DeliveryChannelResult {
  readonly channel: DeliveryChannel;
  readonly status: DeliveryStatus;
  readonly target: string;
  readonly deliveredAt: string;
  readonly provider?: string;
  readonly httpStatus?: number;
  readonly messageId?: string;
  readonly detail: string;
  readonly error?: string;
  readonly payloadPreview?: unknown;
}

export interface DeliveryBatchResult {
  readonly shiftId: string;
  readonly attemptedAt: string;
  readonly dryRun: boolean;
  readonly results: readonly DeliveryChannelResult[];
  readonly allSucceeded: boolean;
}

export interface BrainHandsLoopEntry {
  readonly iteration: number;
  readonly phase: 'plan' | 'execute' | 'guardrail' | 'verify' | 'retry' | 'admit';
  readonly summary: string;
  readonly timestamp: string;
  readonly detail?: string;
}

export interface HookInterception {
  readonly id: string;
  readonly timestamp: string;
  readonly lane: LaneId;
  readonly taskId: string;
  readonly ruleId: string;
  readonly command: string;
  readonly reason: string;
  readonly suggestion: string;
  readonly selfCorrected: boolean;
  readonly recoveryAction?: string;
}

export interface SonarMetricsSnapshot {
  readonly bugs: number;
  readonly vulnerabilities: number;
  readonly securityHotspots: number;
  readonly codeSmells: number;
  readonly coveragePercent: number;
  readonly qualityGate: QualityGateStatus;
}

export interface BrowserVerifyResult {
  readonly ran: boolean;
  readonly passed: boolean;
  readonly targetUrl?: string;
  readonly entryFile?: string;
  readonly browserPath?: string;
  readonly uiFilesChanged: readonly string[];
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly string[];
  readonly screenshotPath?: string;
  readonly title?: string;
  readonly horizontalOverflowPx?: number;
  readonly durationMs: number;
  readonly skippedReason?:
    | 'disabled'
    | 'no_ui_changes'
    | 'browser_not_found'
    | 'no_html_entry'
    | 'kill_switch_active';
  readonly detail: string;
}

export interface LaneTaskResult {
  readonly taskId: string;
  readonly lane: LaneId;
  readonly title: string;
  readonly status: TaskStatus;
  readonly branch?: string;
  readonly worktreePath?: string;
  readonly prUrl?: string;
  readonly prDraft: boolean;
  readonly iterations: number;
  readonly durationMs: number;
  readonly estimatedCostUsd: number;
  readonly summary: string;
  readonly failureReason?: string;
  readonly humanActionRequired?: string;
  readonly diffPreview?: string;
  readonly testsPassed: boolean;
  readonly qualityGate: QualityGateStatus;
  readonly browserVerify?: BrowserVerifyResult;
  readonly loopTrace: readonly BrainHandsLoopEntry[];
  readonly subagentSessionId?: string;
  readonly hookInterceptions: readonly HookInterception[];
}

export interface CrashRecoveryEvent {
  readonly timestamp: string;
  readonly kind: 'checkpoint_saved' | 'process_killed' | 'resumed_from_disk' | 'step_skipped';
  readonly superstep: number;
  readonly stepId: string;
  readonly detail: string;
}

export interface FormalVerificationSummary {
  readonly checkedAt: string;
  readonly modelCheckPassed: boolean;
  readonly statesExplored: number;
  readonly transitionsChecked: number;
  readonly invariantsPassed: number;
  readonly invariantsTotal: number;
  readonly counterexamplesCount: number;
  readonly plantedBugsCaught: number;
  readonly plantedBugsTotal: number;
  readonly anttProofStatus: 'verified' | 'pending';
  readonly anttTheoremsProved: number;
  readonly anttReceiptHash?: string;
}

export interface ShiftState {
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
  readonly executionMode?: ExecutionMode;
  readonly maxConcurrentLanes?: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly endedAt?: string;
  readonly status: 'running' | 'completed' | 'crashed' | 'halted_kill_switch' | 'failed';
  readonly currentStep?: string;
  readonly completedSteps: readonly string[];
  readonly skippedOnResumeSteps: readonly string[];
  readonly tasks: readonly LaneTaskResult[];
  readonly hookInterceptions: readonly HookInterception[];
  readonly crashRecoveryEvents: readonly CrashRecoveryEvent[];
  readonly sonarBefore: SonarMetricsSnapshot;
  readonly sonarAfter: SonarMetricsSnapshot;
  readonly totalCostUsd: number;
  readonly budgetUsd: number;
  readonly estimatedDevHoursSaved: number;
  readonly killSwitchActive: boolean;
  readonly formalVerification?: FormalVerificationSummary;
  readonly delivery?: DeliveryBatchResult;
}

export interface ShiftLogEntry {
  readonly timestamp: string;
  readonly level: 'INFO' | 'WARN' | 'ERROR' | 'HOOK' | 'CHECKPOINT';
  readonly event: string;
  readonly lane?: LaneId;
  readonly taskId?: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}
