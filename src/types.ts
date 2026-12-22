import type { VexReceipt } from './verification/reachability.js';
import type { RegressionCheck, TriageReceipt } from './sonar/triage.js';
import type { MutationReceipt } from './verification/concern-mutation.js';
import type { SonarQualityGateResult } from './sonar/client.js';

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

export type AgentActorRole = 'scout' | 'builder' | 'reviewer' | 'verifier' | 'human';

export type HarnessToolName =
  | 'read_file'
  | 'edit_file'
  | 'run_command'
  | 'search_web'
  | 'git_worktree'
  | 'guardrail_gate';

export type ReviewVerdict = 'APPROVED' | 'CHANGES_REQUESTED';

export interface BrainHandsLoopEntry {
  readonly iteration: number;
  readonly phase: 'plan' | 'execute' | 'guardrail' | 'verify' | 'review' | 'retry' | 'admit';
  readonly summary: string;
  readonly timestamp: string;
  readonly detail?: string;
  readonly actor?: AgentActorRole;
  readonly tool?: HarnessToolName;
  readonly contextWindowItems?: number;
  readonly guardrailBlocked?: boolean;
  readonly reviewVerdict?: ReviewVerdict;
}

export interface ReviewFinding {
  readonly severity: 'blocker' | 'warning';
  readonly rule: string;
  readonly file?: string;
  readonly message: string;
  readonly fixHint: string;
}

export interface ReviewRoundRecord {
  readonly round: number;
  readonly builderAgentId: string;
  readonly reviewerAgentId: string;
  readonly verdict: ReviewVerdict;
  readonly checkedAt: string;
  readonly findings: readonly ReviewFinding[];
  readonly summary: string;
}

export interface HarnessExecutionSummary {
  readonly llmBrainModel: string;
  readonly contextWindowItems: number;
  readonly totalToolCalls: number;
  readonly blockedToolCalls: number;
  readonly toolCounts: Readonly<Record<HarnessToolName, number>>;
}

export interface PreShiftDecisionQuestion {
  readonly id: string;
  readonly lane: LaneId | 'authority';
  readonly category: 'scope' | 'breaking_change' | 'budget' | 'permission';
  readonly prompt: string;
  readonly defaultAnswer: string;
  readonly options: readonly string[];
  readonly answer?: string;
  readonly answeredAt?: string;
  readonly targetRef?: string;
}

export interface AuthorityContract {
  /** Contracts written before mode binding are demo-only. */
  readonly mode?: 'demo' | 'live';
  readonly contractId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly locked: boolean;
  readonly maxBudgetUsd: number;
  readonly maxConcurrentLanes: number;
  readonly maxIterationsPerTask: number;
  readonly reversibleOnly: boolean;
  readonly openDraftPrOnly: boolean;
  readonly allowAutoMerge: boolean;
  readonly allowedTools: readonly ('read_file' | 'edit_file' | 'run_command' | 'search_web')[];
  readonly allowedBranchPrefix: string;
  readonly kickoffPrompt: string;
  readonly decisions: readonly PreShiftDecisionQuestion[];
  readonly sha256: string;
}

export interface MorningDecisionItem {
  readonly id: string;
  readonly shiftId: string;
  readonly number: number;
  readonly lane: LaneId | 'guardrail' | 'authority';
  readonly taskId?: string;
  readonly priority: 'high' | 'normal';
  readonly question: string;
  readonly context: string;
  readonly quickReplies: readonly string[];
  readonly answer?: string;
  readonly answeredAt?: string;
  readonly promotedToContract?: boolean;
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
  readonly decisionId?: string;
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
  readonly reviewRounds?: readonly ReviewRoundRecord[];
  readonly harnessSummary?: HarnessExecutionSummary;
  readonly subagentSessionId?: string;
  readonly hookInterceptions: readonly HookInterception[];
  readonly vex?: VexReceipt;
  readonly triage?: readonly TriageReceipt[];
  readonly regressionChecks?: readonly RegressionCheck[];
  readonly mutation?: MutationReceipt;
  readonly flakeExplanation?: string;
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
  readonly authorityContract?: AuthorityContract;
  readonly morningDecisions?: readonly MorningDecisionItem[];
  readonly delivery?: DeliveryBatchResult;
  readonly checkpointDigest?: string;
  readonly oracleDigest?: string;
  readonly sonarReceipt?: SonarQualityGateResult;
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

export interface LedgerEntry {
  readonly index: number;
  readonly kind: 'genesis' | 'task';
  readonly previousHash: string;
  readonly payload: Record<string, unknown>;
  readonly hash: string;
}

export interface LedgerRoot {
  readonly shiftId: string;
  readonly entryCount: number;
  readonly rootHash: string;
  readonly entries: readonly LedgerEntry[];
}
