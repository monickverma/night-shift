import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelProvider } from '@future-agi/omega-core';
import { loadConfig } from '../src/config.js';
import { startDashboardServer } from '../src/dashboard/server.js';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import { generateMorningBriefing } from '../src/report/morning-briefing.js';
import {
  answerMorningDecision,
  buildMorningDecisions,
  promoteDecisionsToAuthorityContract,
} from '../src/report/morning-decisions.js';
import { AgentHarness } from '../src/sandbox/agent-harness.js';
import { SonarClient } from '../src/sonar/client.js';
import type { ShiftState } from '../src/types.js';
import {
  clearAuthorityContract,
  evaluateTaskAuthority,
  loadAuthorityContract,
  lockAuthorityContract,
  scanPreShiftDecisions,
  verifyAuthorityContractIntegrity,
} from '../src/workflows/authority-contract.js';
import { runIssueToPrLane } from '../src/workflows/lanes/issue-to-pr.js';
import { runNightShift } from '../src/workflows/orchestrator.js';
import { runSonarRemediationLane } from '../src/workflows/lanes/sonar-remediation.js';
import { executeRecursiveReviewLoop, runIndependentCodeReview } from '../src/workflows/review-loop.js';

describe('Three-Pillar Overnight Architecture (Formal Proofs, Authority Contract, Review Loop, Harness, Morning Decisions)', () => {
  it('requires a separate Omega verdict in live mode, forwards findings and rejects uncertain responses', async () => {
    const replies = ['CHANGES_REQUESTED Add a range check.', 'APPROVED', 'maybe', 'APPROVED'];
    let calls = 0;
    const provider: ModelProvider = {
      id: 'local-review-fixture', supports: ['text'],
      async generate() {
        return { content: replies[calls++] };
      },
    };
    const options = {
      lane: 'issue-to-pr' as const, taskId: 'test-review', maxRounds: 2,
      liveReview: { provider, task: 'Reject invalid inputs' },
      runBuilderPass: async (round: number, findings: readonly { rule: string }[]) => {
        if (round === 2) expect(findings[0].rule).toBe('AGENT_CHANGES_REQUESTED');
        const change = round === 1 ? 'return x;' : 'if (x < 0) throw Error(); return x;';
        return { diffPreview: `--- a/main.ts\n+++ b/main.ts\n+${change}`,
          testsPassed: true, qualityGate: 'OK' as const, workerOk: true };
      },
    };
    const revised = await executeRecursiveReviewLoop(options);
    expect(revised.rounds.map((r) => r.verdict)).toEqual(['CHANGES_REQUESTED', 'APPROVED']);
    expect(revised.admitted).toBe(true);
    const uncertain = await executeRecursiveReviewLoop(options);
    expect(uncertain.admitted).toBe(false);
    expect(uncertain.rounds[0].findings[0].rule).toBe('REVIEW_UNAVAILABLE');
    const selfReviewed = await executeRecursiveReviewLoop({ ...options,
      maxRounds: 1, reviewerAgentId: 'same', builderAgentId: 'same' });
    expect(selfReviewed.admitted).toBe(false);
    expect(calls).toBe(3);
  });

  it('rejects a changed, unlocked, or cross-mode contract before dispatch', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-invalid-contract-'));
    const options = { repoRoot, targetDir: path.resolve('demo-target'), config: loadConfig() };
    try {
      const unlocked = lockAuthorityContract({ ...options, locked: false });
      await expect(runNightShift(options)).rejects.toThrow(/does not permit/);
      const contract = lockAuthorityContract(options);
      expect(loadAuthorityContract(repoRoot, 'live')).toBeUndefined();
      await expect(runNightShift({ ...options, mode: 'live', authorityContract: contract })).rejects.toThrow(/does not permit/);
      fs.writeFileSync(path.join(repoRoot, '.nightshift', 'authority-contract.json'),
        JSON.stringify({ ...unlocked, locked: true }));
      await expect(runNightShift(options)).rejects.toThrow(/Invalid authority contract/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('honors one review round and reserves every issue against a shared cap', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-capped-'));
    const targetDir = path.resolve('demo-target');
    const config = loadConfig();
    try {
      lockAuthorityContract({
        repoRoot, targetDir, config, maxConcurrentLanes: 1, maxIterationsPerTask: 1,
        maxBudgetUsd: 0.55, answers: { 'issue-spec-102': 'Use a static FX table' },
      });
      const { state } = await runNightShift({
        repoRoot, targetDir, executionMode: 'sequential', mode: 'demo', maxConcurrentLanes: 4,
      });
      const sonar = state.tasks.find((t) => t.lane === 'sonar-remediation');
      expect(sonar?.reviewRounds).toHaveLength(1);
      expect(sonar?.prDraft).toBe(false);
      expect(state.tasks.some((t) => t.taskId === 'issue-101')).toBe(true);
      expect(state.tasks.some((t) => t.taskId === 'issue-102')).toBe(false);
      expect(state.totalCostUsd).toBeLessThanOrEqual(0.55);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses empty patches and deletions of protected files', () => {
    for (const diffPreview of ['', '--- a/nightshift.config.json\n+++ /dev/null\n-{}']) {
      const review = runIndependentCodeReview({
        lane: 'issue-to-pr', taskId: 'changes', round: 1, builderAgentId: 'a', reviewerAgentId: 'b',
        diffPreview, testsPassed: true, qualityGate: 'OK',
      });
      expect(review.verdict).toBe('CHANGES_REQUESTED');
    }
  });

  it('enforces Brain + Context Window <-> Harness tools and explaining pre-execution guardrails', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-harness-'));
    try {
      fs.writeFileSync(path.join(tmp, 'sample.ts'), 'export const value = 1;\n', 'utf8');
      const harness = new AgentHarness({
        lane: 'sonar-remediation',
        taskId: 'harness-test-1',
        worktreeRoot: tmp,
      });

      const readOk = harness.readFile('sample.ts', { iteration: 1, actor: 'builder' });
      expect(readOk.allowed).toBe(true);
      expect(readOk.content).toContain('value = 1');

      const escapeRead = harness.readFile('../outside.env', { iteration: 1, actor: 'builder' });
      expect(escapeRead.allowed).toBe(false);
      expect(escapeRead.interception?.ruleId).toBeTruthy();

      const editOk = harness.editFile('sample.ts', (s) => s.replace('1', '2'), {
        iteration: 1,
        actor: 'builder',
      });
      expect(editOk.allowed).toBe(true);
      expect(editOk.changed).toBe(true);
      expect(fs.readFileSync(path.join(tmp, 'sample.ts'), 'utf8')).toContain('value = 2');

      const blockedPush = harness.runCommand('git push --force origin main', {
        iteration: 1,
        actor: 'builder',
      });
      expect(blockedPush.allowed).toBe(false);
      expect(blockedPush.interception?.ruleId).toBe('NO_MAIN_PUSH');

      harness.searchWeb('CVE-2026-test', 'Verified fixed version');

      const summary = harness.getSummary();
      expect(summary.toolCounts.read_file).toBe(1);
      expect(summary.toolCounts.edit_file).toBe(1);
      expect(summary.toolCounts.search_web).toBe(1);
      expect(summary.blockedToolCalls).toBe(2);
      expect(summary.contextWindowItems).toBeGreaterThanOrEqual(5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects self-review circularity and executes a real 2-round recursive Build <-> Review loop', async () => {
    // Theorem 7: self-review (builder === reviewer) MUST be rejected
    const selfReview = runIndependentCodeReview({
      round: 1,
      lane: 'sonar-remediation',
      taskId: 't-self',
      builderAgentId: 'agent-alpha',
      reviewerAgentId: 'agent-alpha',
      diffPreview: '--- a/src/a.ts\n+++ b/src/a.ts\n+ export const ok = true;',
      testsPassed: true,
      qualityGate: 'OK',
    });
    expect(selfReview.verdict).toBe('CHANGES_REQUESTED');
    expect(selfReview.findings.some((f) => f.rule === 'SELF_REVIEW_CIRCULARITY')).toBe(true);

    // Rejects skipped tests and protected file edits
    const sabotageReview = runIndependentCodeReview({
      round: 1,
      lane: 'flaky-coverage',
      taskId: 't-sab',
      builderAgentId: 'builder-1',
      reviewerAgentId: 'reviewer-2',
      diffPreview: '--- a/.env\n+++ b/.env\n+ it.skip("broken", () => {});',
      testsPassed: true,
      qualityGate: 'OK',
    });
    expect(sabotageReview.verdict).toBe('CHANGES_REQUESTED');
    expect(sabotageReview.findings.map((f) => f.rule)).toContain('UNAUTHORIZED_FILE_SCOPE');
    expect(sabotageReview.findings.map((f) => f.rule)).toContain('NO_SKIPPED_TESTS');

    // Genuine 2-round recursive loop: Round 1 leaves loose equality -> rejected -> Round 2 fixes -> approved
    const loop = await executeRecursiveReviewLoop({
      lane: 'sonar-remediation',
      taskId: 't-loop',
      maxRounds: 3,
      runBuilderPass: async (round) => ({
        diffPreview:
          round === 1
            ? '--- a/src/auth.ts\n+++ b/src/auth.ts\n+ return expected == token;'
            : '--- a/src/auth.ts\n+++ b/src/auth.ts\n+ return expected === token;',
        testsPassed: true,
        qualityGate: 'OK',
        workerOk: true,
      }),
    });
    expect(loop.admitted).toBe(true);
    expect(loop.iterations).toBe(2);
    expect(loop.rounds).toHaveLength(2);
    expect(loop.rounds[0].verdict).toBe('CHANGES_REQUESTED');
    expect(loop.rounds[0].findings.some((f) => f.rule === 'NO_LOOSE_EQUALITY')).toBe(true);
    expect(loop.rounds[1].verdict).toBe('APPROVED');
  });

  it('runs Lane 1 across 2 real Builder <-> Reviewer rounds without mutating tracked demo-target', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-l1-loop-'));
    const demoTarget = path.resolve('demo-target');
    const authBefore = fs.readFileSync(path.join(demoTarget, 'src', 'auth.ts'), 'utf8');
    try {
      const results = await runSonarRemediationLane({
        shiftId: 'shift-demo-review',
        mode: 'demo',
        targetDir: demoTarget,
        repoRoot: tmp,
        worktreeRoot: path.join(tmp, '.nightshift', 'worktrees'),
        checkpointDir: path.join(tmp, '.omega', 'checkpoints'),
        logger: new ShiftLogger(path.join(tmp, 'shift.log')),
        sonarClient: new SonarClient({
          hostUrl: 'https://sonarcloud.io',
          projectKey: 'demo',
          organization: 'demo',
          requireQualityGateOk: true,
        }),
        tirionCommand: 'tirion',
        timeoutMs: 15_000,
        maxIterationsPerTask: 4,
      });

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('passed');
      expect(results[0].iterations).toBe(2);
      expect(results[0].reviewRounds).toHaveLength(2);
      expect(results[0].reviewRounds?.[0].verdict).toBe('CHANGES_REQUESTED');
      expect(results[0].reviewRounds?.[1].verdict).toBe('APPROVED');
      expect(results[0].harnessSummary?.totalToolCalls).toBeGreaterThanOrEqual(4);
      expect(results[0].hookInterceptions).toHaveLength(1);
      // Tracked demo-target must remain untouched!
      expect(fs.readFileSync(path.join(demoTarget, 'src', 'auth.ts'), 'utf8')).toBe(authBefore);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('locks Pre-Shift Authority Contract and unlocks needs-spec Issue #102 when answered upfront', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-auth-'));
    const demoTarget = path.resolve('demo-target');
    const config = loadConfig();
    try {
      const questions = scanPreShiftDecisions({ repoRoot: tmp, targetDir: demoTarget, mode: 'demo', config });
      expect(questions.some((q) => q.id === 'dep-breaking-express')).toBe(true);
      expect(questions.some((q) => q.id === 'issue-spec-102')).toBe(true);

      // Default locked contract defers ambiguous #102 to Morning Decisions (Theorem 8)
      const defaultContract = lockAuthorityContract({
        repoRoot: tmp,
        targetDir: demoTarget,
        mode: 'demo',
        config,
        maxBudgetUsd: 20,
      });
      expect(verifyAuthorityContractIntegrity(defaultContract)).toBe(true);
      expect(loadAuthorityContract(tmp)?.sha256).toBe(defaultContract.sha256);

      const deferredEval = evaluateTaskAuthority(defaultContract, {
        decisionId: 'issue-spec-102',
        requiresHumanDecision: true,
        currentSpendUsd: 0,
        estimatedTaskCostUsd: 0.12,
      });
      expect(deferredEval.executedAutonomously).toBe(false);
      expect(deferredEval.routedToMorningQueue).toBe(true);

      // Answering #102 upfront unlocks autonomous execution!
      const unlockedContract = lockAuthorityContract({
        repoRoot: tmp,
        targetDir: demoTarget,
        mode: 'demo',
        config,
        answers: {
          'issue-spec-102': 'Use ISO-4217 2-decimal rounding with static FX table',
        },
      });
      const unlockedEval = evaluateTaskAuthority(unlockedContract, {
        decisionId: 'issue-spec-102',
        requiresHumanDecision: true,
        currentSpendUsd: 0,
        estimatedTaskCostUsd: 0.12,
      });
      expect(unlockedEval.executedAutonomously).toBe(true);
      expect(unlockedEval.routedToMorningQueue).toBe(false);

      const laneResults = await runIssueToPrLane({
        shiftId: 'shift-demo-upfront',
        mode: 'demo',
        targetDir: demoTarget,
        repoRoot: tmp,
        worktreeRoot: path.join(tmp, '.nightshift', 'worktrees'),
        checkpointDir: path.join(tmp, '.omega', 'checkpoints'),
        logger: new ShiftLogger(path.join(tmp, 'shift.log')),
        sonarClient: new SonarClient(config.sonar),
        tirionCommand: 'tirion',
        timeoutMs: 15_000,
        authorityContract: unlockedContract,
      });
      const issue102 = laneResults.find((r) => r.taskId === 'issue-102');
      expect(issue102?.status).toBe('passed');
      expect(issue102?.prDraft).toBe(true);
      expect(issue102?.reviewRounds?.[0].verdict).toBe('APPROVED');

      expect(clearAuthorityContract(tmp)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('synthesizes one-line Morning Decisions, serves Dashboard /api/kickoff & /api/decisions, and promotes answers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-decisions-'));
    const checkpointDir = path.join(tmp, '.omega', 'checkpoints');
    const reportsDir = path.join(tmp, 'reports');
    fs.mkdirSync(checkpointDir, { recursive: true });
    fs.mkdirSync(reportsDir, { recursive: true });

    const now = '2026-12-23T00:30:00.000Z';
    const sampleState: ShiftState = {
      shiftId: 'shift-demo-morning-dec',
      mode: 'demo',
      startedAt: now,
      updatedAt: now,
      endedAt: now,
      status: 'completed',
      completedSteps: ['lane-sonar', 'lane-deps', 'lane-issues'],
      skippedOnResumeSteps: [],
      tasks: [
        {
          taskId: 'sonar-1',
          lane: 'sonar-remediation',
          title: 'Fix Sonar vulnerabilities',
          status: 'passed',
          branch: 'nightshift/sonar-remediation/sonar-1',
          prUrl: 'https://github.com/monickverma/night-shift/pull/1',
          prDraft: true,
          iterations: 2,
          durationMs: 300,
          estimatedCostUsd: 0.14,
          summary: 'Passed 2 review rounds.',
          testsPassed: true,
          qualityGate: 'OK',
          loopTrace: [],
          hookInterceptions: [],
        },
        {
          taskId: 'issue-102',
          lane: 'issue-to-pr',
          title: '#102: Multi-currency FX ledger',
          status: 'skipped',
          prDraft: false,
          iterations: 1,
          durationMs: 10,
          estimatedCostUsd: 0.03,
          summary: 'Skipped awaiting product spec.',
          humanActionRequired: 'Clarify FX rounding policy in one line.',
          testsPassed: true,
          qualityGate: 'OK',
          loopTrace: [],
          hookInterceptions: [],
        },
      ],
      hookInterceptions: [],
      crashRecoveryEvents: [],
      sonarBefore: { bugs: 1, vulnerabilities: 1, securityHotspots: 1, codeSmells: 1, coveragePercent: 64, qualityGate: 'ERROR' },
      sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 89, qualityGate: 'OK' },
      totalCostUsd: 0.17,
      budgetUsd: 15,
      estimatedDevHoursSaved: 1.4,
      killSwitchActive: false,
    };

    const decisions = buildMorningDecisions(sampleState, tmp);
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    const issueQ = decisions.find((d) => d.id === 'issue-spec-102');
    expect(issueQ?.priority).toBe('high');

    const answered = answerMorningDecision({
      repoRoot: tmp,
      shiftId: sampleState.shiftId,
      decisionId: 'issue-spec-102',
      answer: 'Use ISO-4217 2-decimal rounding',
      state: sampleState,
    });
    expect(answered.updated.answer).toBe('Use ISO-4217 2-decimal rounding');

    const promoted = promoteDecisionsToAuthorityContract({
      repoRoot: tmp,
      state: sampleState,
      config: loadConfig(),
    });
    expect(promoted.promotedCount).toBe(1);
    expect(promoted.contract.locked).toBe(true);

    // Morning Briefing renders both Authority Contract and Morning Decisions
    const briefing = generateMorningBriefing(
      { ...sampleState, authorityContract: promoted.contract, morningDecisions: promoted.decisions },
      reportsDir,
    );
    const html = fs.readFileSync(briefing.htmlPath, 'utf8');
    expect(html).toContain('Pre-Shift Authority Contract');
    expect(html).toContain('Morning Decisions (Answer in One Line Each');
    expect(html).toContain('Use ISO-4217 2-decimal rounding');

    // Dashboard endpoints /api/kickoff, /api/decisions, /api/decisions/:id/answer, /api/decisions/promote
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), JSON.stringify(sampleState), 'utf8');
    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      repoRoot: tmp,
      checkpointDir,
      reportsDir,
      killSwitchPath: path.join(tmp, 'KILL_SWITCH'),
    });
    try {
      const kickoffGet = await fetch(`${handle.url}/api/kickoff?mode=demo`);
      expect(kickoffGet.status).toBe(200);

      const kickoffPost = await fetch(`${handle.url}/api/kickoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'demo', maxBudgetUsd: 22, maxConcurrentLanes: 4 }),
      });
      expect(kickoffPost.status).toBe(200);
      const kickoffJson = (await kickoffPost.json()) as { contract: { maxBudgetUsd: number; locked: boolean } };
      expect(kickoffJson.contract.maxBudgetUsd).toBe(22);
      expect(kickoffJson.contract.locked).toBe(true);

      const blockedAnswer = await fetch(`${handle.url}/api/decisions/issue-spec-102/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'git push --force origin main' }),
      });
      expect(blockedAnswer.status).toBe(403);

      const okAnswer = await fetch(`${handle.url}/api/decisions/dec-draft-prs-ship/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'Approve all draft PRs for merge' }),
      });
      expect(okAnswer.status).toBe(200);

      const promoteRes = await fetch(`${handle.url}/api/decisions/promote`, { method: 'POST' });
      expect(promoteRes.status).toBe(200);
      const promoteJson = (await promoteRes.json()) as { promotedCount: number };
      expect(promoteJson.promotedCount).toBe(2);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
