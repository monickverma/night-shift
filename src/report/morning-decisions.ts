import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NightShiftConfig } from '../config.js';
import type { AuthorityContract, MorningDecisionItem, ShiftState } from '../types.js';
import { lockAuthorityContract } from '../workflows/authority-contract.js';

interface PersistedMorningDecisionsStore {
  readonly updatedAt: string;
  readonly answersByShift: Record<
    string,
    Record<string, { readonly answer: string; readonly answeredAt: string; readonly promotedToContract?: boolean }>
  >;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function getMorningDecisionsPath(repoRoot = process.cwd()): string {
  return path.join(path.resolve(repoRoot), '.nightshift', 'morning-decisions.json');
}

function loadDecisionsStore(repoRoot = process.cwd()): PersistedMorningDecisionsStore {
  const target = getMorningDecisionsPath(repoRoot);
  if (!fs.existsSync(target)) {
    return { updatedAt: nowIso(), answersByShift: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as Partial<PersistedMorningDecisionsStore>;
    if (parsed && typeof parsed.answersByShift === 'object' && parsed.answersByShift !== null) {
      return {
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso(),
        answersByShift: parsed.answersByShift,
      };
    }
  } catch {
    // Ignore malformed file and start cleanly
  }
  return { updatedAt: nowIso(), answersByShift: {} };
}

function saveDecisionsStore(store: PersistedMorningDecisionsStore, repoRoot = process.cwd()): void {
  const target = getMorningDecisionsPath(repoRoot);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
}

/**
 * Synthesizes crisp, numbered Morning Decision questions designed to be answered in one line
 * each when you wake up (e.g., breaking major upgrades, under-specified issues, draft PR
 * batch sign-off, and repeated guardrail policy blocks).
 */
export function buildMorningDecisions(
  state: ShiftState,
  repoRoot = process.cwd(),
): MorningDecisionItem[] {
  const store = loadDecisionsStore(repoRoot);
  const savedAnswers = store.answersByShift[state.shiftId] ?? {};
  const items: MorningDecisionItem[] = [];
  let seq = 0;

  const pushItem = (
    draft: Omit<MorningDecisionItem, 'number' | 'shiftId' | 'answer' | 'answeredAt' | 'promotedToContract'>,
  ): void => {
    seq += 1;
    const saved = savedAnswers[draft.id];
    items.push({
      ...draft,
      shiftId: state.shiftId,
      number: seq,
      ...(saved
        ? {
            answer: saved.answer,
            answeredAt: saved.answeredAt,
            promotedToContract: saved.promotedToContract,
          }
        : {}),
    });
  };

  // 1. Every honest escalation / skipped / failed task gets a high-priority 1-line decision question
  const queuedTriageKeys = new Set<string>();
  for (const task of state.tasks) {
    if (task.status !== 'needs_human' && task.status !== 'skipped' && task.status !== 'failed') {
      continue;
    }
    for (const receipt of task.triage ?? []) {
      if (receipt.verdict !== 'TRUE_POSITIVE') {
        queuedTriageKeys.add(receipt.key);
      }
    }
    const isIssueSpec = task.lane === 'issue-to-pr' && task.status === 'skipped';
    const isBreakingDep = task.lane === 'dep-cve-upgrade';
    const decisionId = task.decisionId ?? (isIssueSpec
      ? `issue-spec-${task.taskId.replace(/^issue-/, '')}`
      : isBreakingDep
        ? `dep-breaking-${task.taskId.replace(/^dep-/, '').split('-')[0] || task.taskId}`
        : `dec-${task.taskId}`);

    const question = isIssueSpec
      ? `${task.title}: Give a 1-line acceptance spec so tonight's shift builds it, or keep deferred?`
      : isBreakingDep
        ? `${task.title}: Attempt isolated migration branch tonight, defer to manual sprint, or ignore?`
        : `${task.title}: How should tonight's shift proceed after stopping (${task.status.replace('_', ' ')})?`;

    const quickReplies = isIssueSpec
      ? [
          'Use ISO-4217 2-decimal rounding with static FX rates and reject unknown currencies',
          'Defer to next sprint',
          'Close as won\'t-fix',
        ]
      : isBreakingDep
        ? [
            'Defer migration to manual sprint',
            'Attempt isolated experimental migration branch (draft PR only if tests green)',
            'Pin current major version',
          ]
        : [
            'Retry tonight with expanded context',
            'Assign to human engineer',
            'Skip for now',
          ];

    pushItem({
      id: decisionId,
      lane: task.lane,
      taskId: task.taskId,
      priority: 'high',
      question,
      context: task.humanActionRequired ?? task.failureReason ?? task.summary,
      quickReplies,
    });
  }

  // 1b. Theorem 9 defense-in-depth: any non-TP triage receipt carried on a non-escalated
  // task (e.g., mixed TP + FALSE_POSITIVE / NEEDS_REVIEW) MUST still surface in Morning Decisions.
  for (const task of state.tasks) {
    if (task.status === 'needs_human' || task.status === 'skipped' || task.status === 'failed') {
      continue;
    }
    for (const receipt of task.triage ?? []) {
      if (receipt.verdict === 'TRUE_POSITIVE' || queuedTriageKeys.has(receipt.key)) {
        continue;
      }
      queuedTriageKeys.add(receipt.key);
      pushItem({
        id: `triage-review-${receipt.key.replace(/[^a-zA-Z0-9]/g, '-')}`,
        lane: task.lane,
        taskId: task.taskId,
        priority: 'high',
        question: `Manual review (${receipt.verdict}): ${receipt.rule} in ${receipt.component}:${receipt.line} — confirm false positive, remediate, or keep open?`,
        context: receipt.evidence,
        quickReplies: [
          'Confirm false positive (keep documented; never auto-suppress)',
          'Remediate in follow-up shift',
          'Assign to human engineer',
        ],
      });
    }
  }

  // 2. Ready draft PR sign-off question (batch or per-PR merge intent)
  const passedTasks = state.tasks.filter((t) => t.status === 'passed' && t.prDraft);
  if (passedTasks.length > 0) {
    const titles = passedTasks.map((t) => t.taskId).join(', ');
    pushItem({
      id: 'dec-draft-prs-ship',
      lane: 'authority',
      priority: 'normal',
      question: `${passedTasks.length} verified draft PR(s) ready (${titles}). Mark ready for merge, request follow-up tests, or hold?`,
      context: `All passed mechanical tests, SonarQube Quality Gate ${state.sonarAfter.qualityGate}, and independent multi-agent review.`,
      quickReplies: [
        'Approve all draft PRs for merge',
        'Hold for manual diff review after standup',
        'Request extra edge-case unit tests tonight',
      ],
    });
  }

  // 3. Guardrail policy check if hooks intercepted risky commands overnight
  if (state.hookInterceptions.length > 0) {
    const uniqueRules = [...new Set(state.hookInterceptions.map((h) => h.ruleId))];
    pushItem({
      id: 'dec-guardrail-policy',
      lane: 'guardrail',
      priority: 'normal',
      question: `Guardrail hooks blocked ${state.hookInterceptions.length} unsafe command(s) (${uniqueRules.join(', ')}). Keep strict zero-exception rules?`,
      context: state.hookInterceptions
        .slice(0, 2)
        .map((h) => `${h.ruleId}: ${h.command}`)
        .join(' | '),
      quickReplies: [
        'Keep strict zero-exception guardrail hooks',
        'Keep hooks and add command pattern to shift audit alert',
      ],
    });
  }

  return items;
}

export function answerMorningDecision(input: {
  readonly repoRoot?: string;
  readonly shiftId: string;
  readonly decisionId: string;
  readonly answer: string;
  readonly state: ShiftState;
}): { readonly updated: MorningDecisionItem; readonly decisions: MorningDecisionItem[] } {
  const repoRoot = path.resolve(input.repoRoot ?? process.cwd());
  const cleaned = input.answer.replaceAll('\r', ' ').replaceAll('\n', ' ').trim();
  if (!cleaned || cleaned.length > 500) {
    throw new Error('INVALID_DECISION_ANSWER');
  }

  const current = buildMorningDecisions(input.state, repoRoot);
  const exists = current.some((d) => d.id === input.decisionId);
  if (!exists) {
    throw new Error('DECISION_NOT_FOUND');
  }

  const store = loadDecisionsStore(repoRoot);
  const shiftAnswers = { ...(store.answersByShift[input.shiftId] ?? {}) };
  shiftAnswers[input.decisionId] = {
    answer: cleaned,
    answeredAt: nowIso(),
    promotedToContract: false,
  };
  saveDecisionsStore(
    {
      updatedAt: nowIso(),
      answersByShift: {
        ...store.answersByShift,
        [input.shiftId]: shiftAnswers,
      },
    },
    repoRoot,
  );

  const refreshed = buildMorningDecisions(input.state, repoRoot);
  const updated = refreshed.find((d) => d.id === input.decisionId) as MorningDecisionItem;
  return { updated, decisions: refreshed };
}

/**
 * Promotes answered one-line Morning Decisions directly into tonight's locked
 * Pre-Shift Authority Contract, closing the overnight human-in-the-loop cycle.
 */
export function promoteDecisionsToAuthorityContract(input: {
  readonly repoRoot?: string;
  readonly state: ShiftState;
  readonly config: NightShiftConfig;
}): { readonly promotedCount: number; readonly contract: AuthorityContract; readonly decisions: MorningDecisionItem[] } {
  const repoRoot = path.resolve(input.repoRoot ?? process.cwd());
  const current = buildMorningDecisions(input.state, repoRoot);
  const answered = current.filter((d) => typeof d.answer === 'string' && d.answer.trim().length > 0);

  const answersMap: Record<string, string> = {};
  for (const item of answered) {
    answersMap[item.id] = item.answer as string;
  }

  const contract = lockAuthorityContract({
    repoRoot,
    mode: input.state.mode,
    config: input.config,
    answers: answersMap,
    locked: true,
  });

  if (answered.length > 0) {
    const store = loadDecisionsStore(repoRoot);
    const shiftAnswers = { ...(store.answersByShift[input.state.shiftId] ?? {}) };
    for (const item of answered) {
      if (shiftAnswers[item.id]) {
        shiftAnswers[item.id] = {
          ...shiftAnswers[item.id],
          promotedToContract: true,
        };
      }
    }
    saveDecisionsStore(
      {
        updatedAt: nowIso(),
        answersByShift: {
          ...store.answersByShift,
          [input.state.shiftId]: shiftAnswers,
        },
      },
      repoRoot,
    );
  }

  return {
    promotedCount: answered.length,
    contract,
    decisions: buildMorningDecisions(input.state, repoRoot),
  };
}
