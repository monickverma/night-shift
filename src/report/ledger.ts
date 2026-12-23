import crypto from 'node:crypto';
import type { LedgerEntry, LedgerRoot, ShiftState } from '../types.js';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function computeEntryHash(
  index: number,
  kind: 'genesis' | 'task',
  previousHash: string,
  payload: Record<string, unknown>,
): string {
  return sha256(canonicalJson({ index, kind, previousHash, payload }));
}

function buildGenesisPayload(state: ShiftState): Record<string, unknown> {
  return {
    shiftId: state.shiftId,
    mode: state.mode,
    authorityContractId: state.authorityContract?.contractId ?? null,
    authorityContractSha256: state.authorityContract?.sha256 ?? null,
    checkpointDigest: state.checkpointDigest ?? 'unknown',
    oracleDigest: state.oracleDigest ?? 'unknown',
    sonarReceipt: state.sonarReceipt
      ? {
          status: state.sonarReceipt.status,
          source: state.sonarReceipt.source,
          projectKey: state.sonarReceipt.projectKey,
        }
      : { status: state.sonarAfter.qualityGate, source: 'unknown', projectKey: 'unknown' },
    formalVerification: state.formalVerification
      ? {
          modelCheckPassed: state.formalVerification.modelCheckPassed,
          statesExplored: state.formalVerification.statesExplored,
          invariantsPassed: state.formalVerification.invariantsPassed,
          invariantsTotal: state.formalVerification.invariantsTotal,
          anttProofStatus: state.formalVerification.anttProofStatus,
          anttReceiptHash: state.formalVerification.anttReceiptHash ?? null,
        }
      : null,
    morningDecisionCount: state.morningDecisions?.length ?? 0,
    morningDecisionIds: (state.morningDecisions ?? []).map((d) => ({
      id: d.id,
      answered: Boolean(d.answer),
    })),
  };
}

function buildTaskPayload(task: ShiftState['tasks'][number]): Record<string, unknown> {
  return {
    taskId: task.taskId,
    lane: task.lane,
    status: task.status,
    prDraft: task.prDraft,
    prUrl: task.prUrl ?? null,
    decisionId: task.decisionId ?? null,
    testsPassed: task.testsPassed,
    qualityGate: task.qualityGate,
    iterations: task.iterations,
    reviewRounds: (task.reviewRounds ?? []).map((r) => ({
      round: r.round,
      verdict: r.verdict,
      reviewerAgentId: r.reviewerAgentId,
    })),
    hookCount: task.hookInterceptions.length,
    vex: task.vex
      ? {
          packageName: task.vex.packageName,
          advisory: task.vex.advisory,
          status: task.vex.status,
          digest: task.vex.digest,
        }
      : null,
    triage: (task.triage ?? []).map((t) => ({
      key: t.key,
      rule: t.rule,
      component: t.component,
      line: t.line,
      verdict: t.verdict,
    })),
    regressionChecks: (task.regressionChecks ?? []).map((rc) => ({
      round: rc.round,
      remaining: rc.remaining,
      newWarnings: rc.newWarnings,
      passed: rc.passed,
      source: rc.source,
    })),
    mutation: task.mutation
      ? {
          status: task.mutation.status,
          concern: task.mutation.concern,
          baselinePassed: task.mutation.baselinePassed,
          mutantFailed: task.mutation.mutantFailed,
        }
      : null,
    flakeExplanation: task.flakeExplanation ?? null,
  };
}

export function buildLedger(state: ShiftState): LedgerRoot {
  const entries: LedgerEntry[] = [];
  const genesisPrev = '0'.repeat(64);
  const genesisPayload = buildGenesisPayload(state);
  const genesisHash = computeEntryHash(0, 'genesis', genesisPrev, genesisPayload);

  entries.push({
    index: 0,
    kind: 'genesis',
    previousHash: genesisPrev,
    payload: genesisPayload,
    hash: genesisHash,
  });

  let prevHash = genesisHash;
  state.tasks.forEach((task, i) => {
    const index = i + 1;
    const payload = buildTaskPayload(task);
    const hash = computeEntryHash(index, 'task', prevHash, payload);
    entries.push({
      index,
      kind: 'task',
      previousHash: prevHash,
      payload,
      hash,
    });
    prevHash = hash;
  });

  const rootHash = sha256(
    canonicalJson({
      shiftId: state.shiftId,
      entryCount: entries.length,
      tailHash: prevHash,
    }),
  );

  return {
    shiftId: state.shiftId,
    entryCount: entries.length,
    rootHash,
    entries,
  };
}

export function verifyLedger(state: ShiftState, ledger: LedgerRoot): boolean {
  if (!ledger || !Array.isArray(ledger.entries)) return false;
  const expected = buildLedger(state);
  if (ledger.shiftId !== expected.shiftId) return false;
  if (ledger.entryCount !== expected.entryCount) return false;
  if (ledger.entries.length !== expected.entries.length) return false;
  if (ledger.rootHash !== expected.rootHash) return false;

  for (let i = 0; i < expected.entries.length; i += 1) {
    const actual = ledger.entries[i];
    const exp = expected.entries[i];
    if (!actual) return false;
    if (
      actual.index !== exp.index ||
      actual.kind !== exp.kind ||
      actual.previousHash !== exp.previousHash ||
      actual.hash !== exp.hash ||
      canonicalJson(actual.payload) !== canonicalJson(exp.payload)
    ) {
      return false;
    }
  }
  return true;
}
