import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NightShiftConfig } from '../config.js';
import { scanLocalSonarIssues } from '../sonar/client.js';
import type { AuthorityContract, PreShiftDecisionQuestion } from '../types.js';
import { authorityDispatchKernel } from '../verification/verified-kernel.js';
import { loadAdvisories } from './lanes/dep-cve-upgrade.js';
import { loadIssues } from './lanes/issue-to-pr.js';

export const DEFAULT_KICKOFF_PROMPT =
  'We will make all of the decisions at the start, then leave you to run autonomously with as many subagents as you need inside isolated git worktrees, gated by explaining pre-execution hooks and bounded spending authority. Any questions, permissions, or edge cases before we begin?';

const DEFER_PREFIX_RE = /^(?:defer|escalate|skip|hold|no|do not|don't|close|ignore|pin|reject|decline|assign to human|wait|stop|cancel|keep deferred)\b/i;

const DEFAULT_ALLOWED_TOOLS: readonly ('read_file' | 'edit_file' | 'run_command' | 'search_web')[] = [
  'read_file',
  'edit_file',
  'run_command',
  'search_web',
];

export interface ScanKickoffOptions {
  readonly repoRoot?: string;
  readonly targetDir?: string;
  readonly mode?: 'live' | 'demo';
  readonly config: NightShiftConfig;
}

export interface LockContractOptions {
  readonly repoRoot?: string;
  readonly targetDir?: string;
  readonly mode?: 'live' | 'demo';
  readonly config: NightShiftConfig;
  readonly maxBudgetUsd?: number;
  readonly maxConcurrentLanes?: number;
  readonly maxIterationsPerTask?: number;
  readonly kickoffPrompt?: string;
  readonly answers?: Readonly<Record<string, string>>;
  readonly locked?: boolean;
}

export interface TaskAuthorityEvaluation {
  readonly executedAutonomously: boolean;
  readonly routedToMorningQueue: boolean;
  readonly upfrontAnswer?: string;
  readonly reason: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function getAuthorityContractPath(repoRoot = process.cwd(), mode: 'demo' | 'live' = 'demo'): string {
  const file = mode === 'live' ? 'authority-contract.live.json' : 'authority-contract.json';
  return path.join(path.resolve(repoRoot), '.nightshift', file);
}

function computeContractHash(payload: Omit<AuthorityContract, 'sha256'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

export function isDeferralAnswer(answer?: string): boolean {
  if (!answer) {
    return true;
  }
  const trimmed = answer.trim();
  return trimmed.length === 0 || DEFER_PREFIX_RE.test(trimmed);
}

/**
 * Scans the real overnight backlog across all 4 lanes BEFORE a shift begins and surfaces
 * every authority boundary, breaking major upgrade, and ambiguous spec upfront so zero
 * permission interruptions happen at 3 AM.
 */
export function scanPreShiftDecisions(options: ScanKickoffOptions): PreShiftDecisionQuestion[] {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const mode = options.mode ?? 'demo';
  const targetDir = path.resolve(
    options.targetDir ?? (mode === 'demo' ? path.join(repoRoot, 'demo-target') : repoRoot),
  );
  const questions: PreShiftDecisionQuestion[] = [];

  questions.push({
    id: 'authority-budget-charter',
    lane: 'authority',
    category: 'budget',
    prompt: `Grant autonomous spending authority up to $${options.config.authority.maxBudgetUsd.toFixed(2)} across up to ${options.config.authority.maxConcurrentLanes} isolated git worktrees (draft PRs only, zero auto-merge)?`,
    defaultAnswer: `Approved up to $${options.config.authority.maxBudgetUsd.toFixed(2)} (reversible draft PRs only)`,
    options: [
      `Approved up to $${options.config.authority.maxBudgetUsd.toFixed(2)} (reversible draft PRs only)`,
      'Approved up to $5.00 conservative cap',
      'Approved up to $25.00 extended overnight shift',
    ],
  });

  questions.push({
    id: 'authority-hook-policy',
    lane: 'authority',
    category: 'permission',
    prompt:
      'Enforce baby-proof pre-execution explaining hooks (block rm -rf, force-push, main push, .env reads, DROP TABLE, worktree escapes) and independent multi-agent review before PR admission?',
    defaultAnswer: 'Enforce all 6 explaining hooks + independent reviewer gate',
    options: [
      'Enforce all 6 explaining hooks + independent reviewer gate',
      'Enforce hooks + require 2 review rounds on security changes',
    ],
  });

  const sonarIssues = scanLocalSonarIssues(targetDir);
  if (sonarIssues.length > 0) {
    questions.push({
      id: 'sonar-scope',
      lane: 'sonar-remediation',
      category: 'scope',
      prompt: `Lane 1 detected ${sonarIssues.length} open Sonar finding(s) (${sonarIssues.slice(0, 3).map((i) => i.rule).join(', ')}). Remediate in isolated worktree and open a draft PR after independent review?`,
      defaultAnswer: 'Remediate all detected findings in isolated worktree',
      options: [
        'Remediate all detected findings in isolated worktree',
        'Remediate BLOCKER and CRITICAL security issues only',
        'Skip Sonar lane tonight',
      ],
    });
  }

  const advisories = loadAdvisories(targetDir, mode, repoRoot);
  for (const adv of advisories) {
    if (adv.breakingMajor) {
      questions.push({
        id: `dep-breaking-${adv.packageName}`,
        lane: 'dep-cve-upgrade',
        category: 'breaking_change',
        targetRef: adv.packageName,
        prompt: `Breaking major CVE on "${adv.packageName}" (${adv.currentVersion} -> ${adv.targetVersion}, ${adv.cve}). How should Night Shift handle it tonight?`,
        defaultAnswer: 'Escalate to Morning Decisions (do not force breaking major)',
        options: [
          'Escalate to Morning Decisions (do not force breaking major)',
          'Attempt isolated experimental migration branch (draft PR only if tests green)',
          'Skip this package tonight',
        ],
      });
    }
  }

  const issues = loadIssues(targetDir, mode, repoRoot);
  for (const issue of issues) {
    if (issue.requiresProductDecision) {
      questions.push({
        id: `issue-spec-${issue.number}`,
        lane: 'issue-to-pr',
        category: 'scope',
        targetRef: String(issue.number),
        prompt: `GitHub #${issue.number} ("${issue.title}") is flagged needs-spec. Provide a 1-line acceptance spec now so Night Shift implements it tonight, or defer to Morning Decisions:`,
        defaultAnswer: 'Defer to Morning Decisions (refuse to guess ambiguous spec)',
        options: [
          'Defer to Morning Decisions (refuse to guess ambiguous spec)',
          'Use ISO-4217 2-decimal rounding with static FX rate table and reject unknown currency codes',
        ],
      });
    }
  }

  return questions;
}

export function buildAuthorityContract(options: LockContractOptions): AuthorityContract {
  const now = nowIso();
  const baseQuestions = scanPreShiftDecisions({
    repoRoot: options.repoRoot,
    targetDir: options.targetDir,
    mode: options.mode,
    config: options.config,
  });

  const existing = loadAuthorityContract(options.repoRoot, options.mode);
  const answerMap = new Map<string, string>();
  if (existing) {
    for (const d of existing.decisions) {
      if (d.answer && d.answer.trim().length > 0) {
        answerMap.set(d.id, d.answer.trim());
      }
    }
  }
  if (options.answers) {
    for (const [k, v] of Object.entries(options.answers)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        answerMap.set(k, v.trim());
      }
    }
  }

  const decisions: PreShiftDecisionQuestion[] = baseQuestions.map((q) => {
    const provided = answerMap.get(q.id);
    const resolvedAnswer = provided ?? (options.locked === false ? undefined : q.defaultAnswer);
    return {
      ...q,
      ...(resolvedAnswer ? { answer: resolvedAnswer, answeredAt: now } : {}),
    };
  });

  // Preserve any extra custom answers (for example, promoted morning decisions for specific taskIds)
  const knownIds = new Set(decisions.map((d) => d.id));
  for (const [id, answer] of answerMap.entries()) {
    if (!knownIds.has(id)) {
      decisions.push({
        id,
        lane: 'authority',
        category: 'scope',
        prompt: `Custom upfront directive (${id})`,
        defaultAnswer: answer,
        options: [answer],
        answer,
        answeredAt: now,
      });
    }
  }

  const rawBudget = Number(
    options.maxBudgetUsd ?? existing?.maxBudgetUsd ?? options.config.authority.maxBudgetUsd,
  );
  if (!Number.isFinite(rawBudget) || rawBudget <= 0) throw new Error('INVALID_BUDGET');
  const maxBudgetUsd = rawBudget;
  const maxConcurrentLanes = Math.max(
    1,
    Math.min(
      4,
      Math.floor(
        options.maxConcurrentLanes ??
          existing?.maxConcurrentLanes ??
          options.config.authority.maxConcurrentLanes,
      ),
    ),
  );
  const maxIterationsPerTask = Math.max(
    1,
    Math.min(
      8,
      Math.floor(
        options.maxIterationsPerTask ??
          existing?.maxIterationsPerTask ??
          options.config.authority.maxIterationsPerTask,
      ),
    ),
  );

  const unsigned: Omit<AuthorityContract, 'sha256'> = {
    mode: options.mode ?? 'demo',
    contractId: existing?.contractId ?? `contract-${crypto.randomBytes(3).toString('hex')}`,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    locked: options.locked ?? true,
    maxBudgetUsd,
    maxConcurrentLanes,
    maxIterationsPerTask,
    reversibleOnly: !options.config.authority.allowAutoMerge && options.config.authority.openDraftPrOnly,
    openDraftPrOnly: options.config.authority.openDraftPrOnly,
    allowAutoMerge: options.config.authority.allowAutoMerge,
    allowedTools: DEFAULT_ALLOWED_TOOLS,
    allowedBranchPrefix: options.config.authority.targetBranchPrefix,
    kickoffPrompt: (options.kickoffPrompt ?? existing?.kickoffPrompt ?? DEFAULT_KICKOFF_PROMPT).trim(),
    decisions,
  };

  return {
    ...unsigned,
    sha256: computeContractHash(unsigned),
  };
}

export function saveAuthorityContract(contract: AuthorityContract, repoRoot = process.cwd()): string {
  const target = getAuthorityContractPath(repoRoot, contract.mode);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

export function loadAuthorityContract(repoRoot = process.cwd(), mode: 'demo' | 'live' = 'demo'): AuthorityContract | undefined {
  const target = getAuthorityContractPath(repoRoot, mode);
  if (!fs.existsSync(target)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as Partial<AuthorityContract>;
    if (!parsed || typeof parsed.contractId !== 'string' || !Array.isArray(parsed.decisions) ||
        (parsed.mode ?? 'demo') !== mode || !verifyAuthorityContractIntegrity(parsed as AuthorityContract)) {
      return undefined;
    }
    return parsed as AuthorityContract;
  } catch {
    return undefined;
  }
}

export function lockAuthorityContract(options: LockContractOptions): AuthorityContract {
  const contract = buildAuthorityContract({ ...options, locked: options.locked ?? true });
  saveAuthorityContract(contract, options.repoRoot);
  return contract;
}

export function clearAuthorityContract(repoRoot = process.cwd(), mode: 'demo' | 'live' = 'demo'): boolean {
  const target = getAuthorityContractPath(repoRoot, mode);
  if (fs.existsSync(target)) {
    fs.rmSync(target, { force: true });
    return true;
  }
  return false;
}

export function verifyAuthorityContractIntegrity(contract: AuthorityContract): boolean {
  const { sha256, ...unsigned } = contract;
  return computeContractHash(unsigned) === sha256;
}

export function canDispatchWorkers(contract: AuthorityContract): boolean {
  return verifyAuthorityContractIntegrity(contract) &&
    contract.locked && contract.reversibleOnly && contract.openDraftPrOnly && !contract.allowAutoMerge &&
    Number.isFinite(contract.maxBudgetUsd) && contract.maxBudgetUsd > 0 &&
    Number.isInteger(contract.maxConcurrentLanes) && contract.maxConcurrentLanes >= 1 &&
    Number.isInteger(contract.maxIterationsPerTask) && contract.maxIterationsPerTask >= 1 &&
    contract.allowedTools.includes('read_file') && contract.allowedTools.includes('edit_file') &&
    contract.allowedTools.includes('run_command');
}

/**
 * Evaluates a candidate overnight task against the locked Pre-Shift Authority Contract
 * using the formally machine-checked `authorityDispatchKernel` (Theorem 8).
 */
export function evaluateTaskAuthority(
  contract: AuthorityContract | undefined,
  input: {
    readonly decisionId?: string;
    readonly requiresHumanDecision: boolean;
    readonly currentSpendUsd: number;
    readonly estimatedTaskCostUsd: number;
  },
): TaskAuthorityEvaluation {
  const matchedDecision =
    input.decisionId && contract
      ? contract.decisions.find((d) => d.id === input.decisionId)
      : undefined;
  const upfrontAnswer = matchedDecision?.answer;
  const upfrontDecisionProvided =
    input.requiresHumanDecision && !isDeferralAnswer(upfrontAnswer);

  const spendCents = Math.max(0, Math.round(input.currentSpendUsd * 100));
  const taskCostCents = Math.max(0, Math.round(input.estimatedTaskCostUsd * 100));
  const budgetCents = Math.max(
    0,
    Math.round((contract?.maxBudgetUsd ?? 15) * 100),
  );

  const decision = authorityDispatchKernel({
    contractLocked: contract ? canDispatchWorkers(contract) : true,
    spend: spendCents,
    taskCost: taskCostCents,
    authorityBudget: budgetCents,
    reversibleOnly: contract ? contract.reversibleOnly : true,
    requiresHumanDecision: input.requiresHumanDecision,
    upfrontDecisionProvided,
  });

  if (decision.routedToMorningQueue) {
    return {
      executedAutonomously: false,
      routedToMorningQueue: true,
      upfrontAnswer,
      reason:
        'Ambiguous or breaking task lacks an upfront go-ahead in the Shift Authority Contract; routing to Morning Decisions without guessing.',
    };
  }
  if (!decision.executedAutonomously) {
    return {
      executedAutonomously: false,
      routedToMorningQueue: false,
      upfrontAnswer,
      reason:
        'Task exceeds locked pre-shift authority boundary (contract unlocked, non-reversible config, or spending authority cap reached).',
    };
  }
  return {
    executedAutonomously: true,
    routedToMorningQueue: false,
    upfrontAnswer: upfrontDecisionProvided ? upfrontAnswer : undefined,
    reason: upfrontDecisionProvided
      ? `Authorized upfront via Shift Authority Contract (${input.decisionId}): "${upfrontAnswer}".`
      : 'Authorized within locked Shift Authority Contract spending and reversibility bounds.',
  };
}
