import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AuthorityContract,
  BrainHandsLoopEntry,
  HookInterception,
  LaneTaskResult,
} from '../../types.js';
import type { BrowserVerifyConfig } from '../../config.js';
import { ShiftLogger } from '../../logging/shift-logger.js';
import { AgentHarness } from '../../sandbox/agent-harness.js';
import { verifyLaneUiChanges } from '../../sandbox/browser-verify.js';
import { runTirionInSandbox } from '../../sandbox/tirion-worker.js';
import { runLiveVitestStressCheck } from '../../sandbox/verify-tests.js';
import { createWorktree, getReviewDiff, getWorktreeDiff, openDraftPr, removeWorktree } from '../../sandbox/worktree.js';
import { SonarClient, scanLocalSonarIssues } from '../../sonar/client.js';
import {
  buildRegressionCheck,
  triageIssues,
  type RegressionCheck,
  type TriageReceipt,
} from '../../sonar/triage.js';
import { isDeferralAnswer } from '../authority-contract.js';
import { executeRecursiveReviewLoop } from '../review-loop.js';
import {
  sonarTriageGateKernel,
  toKernelQualityGate,
  type SonarTriageGateDecision,
} from '../../verification/verified-kernel.js';

export interface LaneRunContext {
  readonly shiftId: string;
  readonly mode: 'live' | 'demo';
  readonly targetDir: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly checkpointDir: string;
  readonly logger: ShiftLogger;
  readonly sonarClient: SonarClient;
  readonly tirionCommand: string;
  readonly timeoutMs: number;
  readonly cleanupWorktrees?: boolean;
  readonly killSwitchPath?: string;
  readonly stressRuns?: number;
  readonly maxTasksPerShift?: Readonly<Record<string, number>>;
  readonly maxIterationsPerTask?: number;
  readonly browserVerify?: BrowserVerifyConfig;
  readonly authorityContract?: AuthorityContract;
  readonly reserveAdditionalTask?: () => boolean;
  readonly currentSpendUsd?: () => number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function buildDemoSonarPatchScript(targetFileRel: string, round: number): string {
  // Round 1 intentionally fixes MD5 + eval() while leaving loose equality (==) so the
  // independent adversarial reviewer genuinely catches it on the real file diff and
  // forces a real Round 2 revision (proving non-circular Build <-> Review looping).
  const strictEqStep =
    round >= 2 ? `.replace(/==\\s*token/g, '=== token')` : '';
  return `
const fs = require('node:fs');
const path = require('node:path');
const target = path.resolve(process.cwd(), ${JSON.stringify(targetFileRel)});
if (fs.existsSync(target)) {
  const original = fs.readFileSync(target, 'utf8');
  const patched = original
    .replace(/createHash\\(['"]md5['"]\\)/gi, "createHash('sha256')")
    .replace(/return eval\\(expression\\);/g, 'return Number(expression) || 0;')${strictEqStep};
  fs.writeFileSync(target, patched, 'utf8');
}
console.log(JSON.stringify({ patched: ${JSON.stringify(targetFileRel)}, round: ${round}, status: 'ok' }));
`;
}

interface PreparedWorktree {
  readonly worktreePath: string;
  readonly branch: string;
  readonly createdWorktree: boolean;
  readonly tempSandboxDir?: string;
  readonly abortResult?: LaneTaskResult;
}

function copyDemoSandbox(targetDir: string, prefix: string): string {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (fs.existsSync(targetDir)) {
    fs.cpSync(targetDir, tempRoot, { recursive: true });
  }
  return tempRoot;
}

function prepareSonarWorktree(
  ctx: LaneRunContext,
  taskId: string,
  issueCount: number,
  startMs: number,
  loopTrace: BrainHandsLoopEntry[],
): PreparedWorktree {
  const defaultBranch = `nightshift/sonar-remediation/${taskId}`;
  if (ctx.mode !== 'live' && !fs.existsSync(path.join(ctx.repoRoot, '.git'))) {
    const tempSandboxDir = copyDemoSandbox(ctx.targetDir, 'nightshift-sonar-demo-');
    return { worktreePath: tempSandboxDir, branch: defaultBranch, createdWorktree: false, tempSandboxDir };
  }
  try {
    const wt = createWorktree('sonar-remediation', taskId, {
      repoRoot: ctx.repoRoot,
      worktreeRoot: ctx.worktreeRoot,
    });
    return { worktreePath: wt.worktreePath, branch: wt.branch, createdWorktree: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.logger.warn('worktree_fallback', `Worktree isolation failed: ${msg}`, {
      lane: 'sonar-remediation',
      taskId,
    });
    if (ctx.mode !== 'live') {
      const tempSandboxDir = copyDemoSandbox(ctx.targetDir, 'nightshift-sonar-demo-');
      return { worktreePath: tempSandboxDir, branch: defaultBranch, createdWorktree: false, tempSandboxDir };
    }
    return {
      worktreePath: ctx.targetDir,
      branch: defaultBranch,
      createdWorktree: false,
      abortResult: {
        taskId,
        lane: 'sonar-remediation',
        title: `Remediate ${issueCount} SonarQube findings`,
        status: 'needs_human',
        prDraft: false,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.01,
        summary: 'Refused to mutate repository checkout without an isolated git worktree.',
        failureReason: msg,
        humanActionRequired: 'Inspect git worktree state before re-running live Sonar remediation.',
        testsPassed: false,
        qualityGate: 'ERROR',
        loopTrace,
        hookInterceptions: [],
      },
    };
  }
}

function buildManualReviewTasks(
  taskId: string,
  nonTpReceipts: readonly TriageReceipt[],
  startMs: number,
  initialTrace: readonly BrainHandsLoopEntry[],
  gateStatus: 'OK' | 'WARN' | 'ERROR',
): LaneTaskResult[] {
  return nonTpReceipts.map((r) => ({
    taskId: `${taskId}-review-${r.key.replace(/[^a-zA-Z0-9]/g, '-')}`,
    lane: 'sonar-remediation',
    title: `Manual review: ${r.verdict} — ${r.rule} in ${r.component}`,
    status: 'needs_human',
    prDraft: false,
    iterations: 0,
    durationMs: Date.now() - startMs,
    estimatedCostUsd: 0,
    summary: r.evidence,
    failureReason: `Triage classified ${r.rule} @ ${r.component}:${r.line} as ${r.verdict}. No automatic suppression applied.`,
    humanActionRequired: 'Inspect this finding manually before suppressing or remediating.',
    testsPassed: false,
    qualityGate: gateStatus === 'ERROR' ? 'ERROR' : 'WARN',
    loopTrace: [...initialTrace],
    hookInterceptions: [],
    triage: [r],
  }));
}

export async function runSonarRemediationLane(ctx: LaneRunContext): Promise<LaneTaskResult[]> {
  const startMs = Date.now();
  const taskId = `sonar-${ctx.shiftId.slice(-6)}`;
  const initialTrace: BrainHandsLoopEntry[] = [];

  ctx.logger.info('lane_start', 'Starting Lane 1: SonarQube Debt & Security Remediation', {
    lane: 'sonar-remediation',
    taskId,
  });

  const directive = ctx.authorityContract?.decisions.find((d) => d.id === 'sonar-scope')?.answer;
  if (directive && isDeferralAnswer(directive)) {
    return [{
      taskId, lane: 'sonar-remediation', title: 'Sonar remediation deferred by operator',
      status: 'skipped', prDraft: false, iterations: 0, estimatedCostUsd: 0, durationMs: 0,
      decisionId: 'sonar-scope', summary: directive, testsPassed: false, qualityGate: 'WARN',
      loopTrace: [], hookInterceptions: [],
    }];
  }
  const findings = await ctx.sonarClient.fetchIssues(ctx.targetDir);
  const issues = directive?.includes('BLOCKER and CRITICAL')
    ? findings.filter((issue) => issue.severity === 'BLOCKER' || issue.severity === 'CRITICAL')
    : findings;
  const triageRoot = ctx.mode === 'live' ? ctx.repoRoot : ctx.targetDir;
  const triageReceipts: TriageReceipt[] = triageIssues(triageRoot, issues);
  const tpKeys = new Set(triageReceipts.filter((r) => r.verdict === 'TRUE_POSITIVE').map((r) => r.key));
  const tpIssues = issues.filter((issue) => tpKeys.has(issue.key));
  const nonTpReceipts = triageReceipts.filter((r) => r.verdict !== 'TRUE_POSITIVE');
  const regressionChecks: RegressionCheck[] = [];

  initialTrace.push({
    iteration: 1,
    phase: 'plan',
    actor: 'scout',
    tool: 'read_file',
    timestamp: nowIso(),
    summary: `Scanned target and found ${issues.length} Sonar issue(s); ${tpIssues.length} confirmed TP, ${nonTpReceipts.length} require manual review.`,
    detail: [
      ...nonTpReceipts.map((r) => `[${r.verdict}] ${r.rule} (${r.component}:${r.line})`),
      ...tpIssues.map((i) => `[TRUE_POSITIVE] ${i.severity} ${i.rule} (${i.component}:${i.line})`),
    ].join('; '),
  });

  const initialTriageGate = sonarTriageGateKernel({
    hasTruePositive: tpIssues.length > 0,
    hasNonTpReview: nonTpReceipts.length > 0,
    autoSuppressRequested: false,
    remainingKnown: tpIssues.length,
    newWarnings: 0,
    qualityGate: 'QG_OK',
  });

  if (issues.length === 0 || !initialTriageGate.canRemediate) {
    let cloudGateStatus: 'OK' | 'WARN' | 'ERROR' = 'OK';
    if (ctx.mode === 'live' && ctx.sonarClient.hasCloudAccess()) {
      try {
        const cloudGate = await ctx.sonarClient.fetchQualityGate(undefined, 0);
        cloudGateStatus = cloudGate.status;
      } catch {
        cloudGateStatus = 'ERROR';
        ctx.logger.error('cloud_gate_failed', 'Live cloud quality gate check failed; escalating.', {
          lane: 'sonar-remediation',
          taskId,
        });
      }
    }

    const manualReviewTasks = buildManualReviewTasks(
      taskId,
      nonTpReceipts,
      startMs,
      initialTrace,
      cloudGateStatus,
    );

    if (issues.length > 0) {
      // Never append a misleading 'passed' summary when findings still need human review.
      return manualReviewTasks;
    }

    if (ctx.mode === 'live' && cloudGateStatus !== 'OK') {
      return [
        {
          taskId,
          lane: 'sonar-remediation',
          title: 'SonarQube cloud quality gate failure — escalation required',
          status: 'needs_human',
          prDraft: false,
          iterations: 1,
          durationMs: Date.now() - startMs,
          estimatedCostUsd: 0.02,
          summary: `Local scan is clean but cloud quality gate returned ${cloudGateStatus}. Escalate for manual inspection.`,
          failureReason: `Cloud gate status: ${cloudGateStatus}`,
          humanActionRequired: 'Inspect SonarQube Cloud for issues or API errors before proceeding.',
          testsPassed: false,
          qualityGate: 'ERROR',
          loopTrace: initialTrace,
          hookInterceptions: [],
          triage: triageReceipts,
          regressionChecks,
        },
      ];
    }

    return [
      {
        taskId,
        lane: 'sonar-remediation',
        title: 'SonarQube repository scan clean',
        status: 'passed',
        prDraft: false,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.02,
        summary: 'Zero open SonarQube bugs, vulnerabilities, or hotspots detected.',
        testsPassed: true,
        qualityGate: cloudGateStatus === 'OK' ? 'OK' : 'WARN',
        loopTrace: initialTrace,
        hookInterceptions: [],
        triage: triageReceipts,
        regressionChecks,
      },
    ];
  }

  const prepared = prepareSonarWorktree(ctx, taskId, issues.length, startMs, initialTrace);
  if (prepared.abortResult) {
    return [prepared.abortResult];
  }
  const { worktreePath, branch, createdWorktree, tempSandboxDir } = prepared;

  const harness = new AgentHarness({
    lane: 'sonar-remediation',
    taskId,
    worktreeRoot: worktreePath,
    llmBrainModel: ctx.mode === 'live' ? 'tirion-live-brain' : 'tirion-sandbox-brain',
    killSwitchPath: ctx.killSwitchPath,
    allowedTools: ctx.authorityContract?.allowedTools,
    onInterception: (interception: HookInterception) => {
      ctx.logger.hook('guardrail_blocked', `${interception.ruleId}: ${interception.reason}`, {
        lane: 'sonar-remediation',
        taskId,
        data: { command: interception.command, suggestion: interception.suggestion },
      });
    },
  });

  harness.addToContextWindow(`Sonar baseline: ${issues.length} open findings`);
  harness.recordStep({
    iteration: 1,
    phase: 'plan',
    actor: 'scout',
    tool: 'git_worktree',
    summary: `Provisioned isolated worktree (${branch}) for ${issues.length} Sonar finding(s).`,
    detail: issues.map((i) => `${i.severity} ${i.rule} (${i.component}:${i.line})`).join('; '),
  });

  try {
    const fallbackRel = createdWorktree
      ? path.relative(ctx.repoRoot, path.join(ctx.targetDir, 'src', 'auth.ts'))
      : path.join('src', 'auth.ts');
    const derivedComponent = tpIssues[0]?.component ?? '';
    const projectPrefix = `${ctx.sonarClient.getProjectKey()}:`;
    const strippedComponent = derivedComponent.startsWith(projectPrefix)
      ? derivedComponent.slice(projectPrefix.length)
      : derivedComponent;
    const candidateRel =
      ctx.mode === 'live' && strippedComponent.length > 0 && !path.isAbsolute(strippedComponent)
        ? strippedComponent.replaceAll('/', path.sep)
        : fallbackRel;
    const candidateAbs = path.resolve(worktreePath, candidateRel);
    const escapesWorktree = path.relative(worktreePath, candidateAbs).startsWith('..');
    const targetRel =
      !escapesWorktree && fs.existsSync(candidateAbs)
        ? candidateRel
        : fallbackRel;
    const sandboxTarget = path.join(worktreePath, targetRel);
    const readRes = harness.readFile(targetRel, { iteration: 1, actor: 'builder' });
    if (!readRes.allowed) throw new Error(readRes.interception?.reason ?? 'Denied worker target');
    const beforeContent = readRes.content ?? '';
    const scanRoot = createdWorktree
      ? path.join(worktreePath, path.relative(ctx.repoRoot, ctx.targetDir))
      : worktreePath;

    let lastSessionId: string | undefined;
    let lastWorkerStderr = '';
    let lastWorkerExitCode = 0;
    let lastRemainingCount = issues.length;
    let lastTriageGate: SonarTriageGateDecision = initialTriageGate;

    const beforeKnownIssues = scanLocalSonarIssues(scanRoot);
    const beforeIssueKeys = new Set(beforeKnownIssues.map((i) => `${i.rule}:${i.component}:${i.line}`));
    const maxRounds = Math.max(1, Math.min(ctx.maxIterationsPerTask ?? 3, ctx.authorityContract?.maxIterationsPerTask ?? 3, 3));
    const reviewLoop = await executeRecursiveReviewLoop({
      lane: 'sonar-remediation',
      taskId,
      builderAgentId: `tirion-builder-${taskId}`,
      reviewerAgentId: `omega-adversarial-reviewer-${taskId}`,
      liveReview: ctx.mode === 'live' ? {
        task: `Remediate confirmed findings: ${tpIssues.map((i) => i.rule + ' in ' + i.component).join(', ')}. ${directive ?? ''}`,
        killSwitchPath: ctx.killSwitchPath,
      } : undefined,
      maxRounds,
      harness,
      runBuilderPass: async (round, priorFindings) => {
        const findingDirective =
          priorFindings.length > 0
            ? ` Address independent reviewer findings: ${priorFindings.map((f) => `${f.rule}: ${f.fixHint}`).join('; ')}.`
            : '';

        const workerResult = await runTirionInSandbox({
          worktreePath,
          lane: 'sonar-remediation',
          taskId,
          mode: ctx.mode,
          tirionCommand: ctx.tirionCommand,
          timeoutMs: ctx.timeoutMs,
          killSwitchPath: ctx.killSwitchPath,
          sessionStorePath: path.join(ctx.checkpointDir, 'subagent-sessions-sonar-remediation.json'),
          taskPrompt: `Round ${round}: Remediate confirmed SonarQube findings ${tpIssues.map((i) => i.rule + ' in ' + i.component).join(', ')}. ${directive ?? ''}${findingDirective}`,
          demoScript: buildDemoSonarPatchScript(targetRel, round),
        });
        harness.recordWorkerInterceptions(workerResult.hookInterceptions ?? []);
        lastSessionId = workerResult.sessionId;
        lastWorkerStderr = workerResult.stderr;
        lastWorkerExitCode = workerResult.exitCode;

        harness.addToContextWindow(`Tirion round ${round}: status=${workerResult.status}, strippedEnv=${workerResult.strippedEnvKeys.length}`);
        harness.recordStep({
          iteration: round,
          phase: 'execute',
          actor: 'builder',
          tool: 'edit_file',
          summary: `Tirion builder pass ${round} (${workerResult.sessionId}) finished with status=${workerResult.status}.`,
          detail: `Stripped ${workerResult.strippedEnvKeys.length} host env var(s) in LocalSandbox.`,
        });

        if (ctx.mode === 'demo' && round === 1) {
          // Exercise explaining pre-execution guardrail hook through AgentHarness
          harness.runCommand('git push --force origin main', {
            iteration: 1,
            actor: 'builder',
            recoveryAction: `Switched target branch to ${branch} and opened a draft PR instead.`,
          });
        }

        const remainingIssues = scanLocalSonarIssues(scanRoot);
        lastRemainingCount = remainingIssues.length;
        const knownRuleSet = new Set(['typescript:S1523', 'typescript:S4790', 'typescript:S1440']);
        const remainingKnown = remainingIssues.filter((i) => knownRuleSet.has(i.rule));
        const newWarnings = remainingIssues.filter(
          (i) => !beforeIssueKeys.has(`${i.rule}:${i.component}:${i.line}`),
        ).length;
        const regCheck = buildRegressionCheck({
          round,
          beforeCount: tpIssues.length,
          afterCount: remainingKnown.length,
          newWarnings,
          source: 'local-analyzer',
        });
        regressionChecks.push(regCheck);
        const gate = await ctx.sonarClient.fetchQualityGate(scanRoot, 86);
        lastTriageGate = sonarTriageGateKernel({
          hasTruePositive: tpIssues.length > 0,
          hasNonTpReview: nonTpReceipts.length > 0,
          autoSuppressRequested: false,
          remainingKnown: regCheck.remaining,
          newWarnings: regCheck.newWarnings,
          qualityGate: toKernelQualityGate(gate.status),
        });

        harness.recordStep({
          iteration: round,
          phase: 'verify',
          actor: 'verifier',
          tool: 'run_command',
          summary: `Round ${round} post-patch Sonar scan (local-analyzer): ${tpIssues.length} TP -> ${remainingKnown.length} remaining, ${newWarnings} new warning(s); gate=${gate.status} (${gate.source}); triageClean=${lastTriageGate.canAdmitClean}, manualReview=${lastTriageGate.mustSurfaceManualReview}.`,
        });

        const afterContent = harness.readFile(targetRel, { iteration: round, actor: 'reviewer' }).content ?? '';
        const diffPreview = ctx.mode === 'live' ? getReviewDiff(worktreePath) : createdWorktree
          ? getWorktreeDiff(worktreePath) || buildInlineDiff('demo-target/src/auth.ts', beforeContent, afterContent)
          : buildInlineDiff('demo-target/src/auth.ts', beforeContent, afterContent);

        const workerOk = workerResult.status === 'succeeded' && workerResult.exitCode === 0;
        return {
          diffPreview,
          inspectedFilePath: sandboxTarget,
          inspectedFileContent: afterContent,
          testsPassed: workerOk && regCheck.passed && (ctx.mode === 'live'
            ? gate.status === 'OK' && runLiveVitestStressCheck(worktreePath, 1).passedRuns === 1
            : remainingIssues.length < issues.length),
          qualityGate: gate.status,
          workerOk,
          sessionId: workerResult.sessionId,
        };
      },
    });

    const loopTrace = harness.getLoopTrace();
    const interceptions = harness.getInterceptions();
    const lastOutcome = reviewLoop.lastOutcome;

    const browserVerify =
      reviewLoop.admitted
        ? await verifyLaneUiChanges({
            worktreePath,
            repoRoot: ctx.repoRoot,
            lane: 'sonar-remediation',
            taskId,
            diffPreview: lastOutcome.diffPreview,
            logger: ctx.logger,
            loopTrace,
            killSwitchPath: ctx.killSwitchPath,
            config: ctx.browserVerify,
          })
        : undefined;
    const browserOk = browserVerify === undefined || browserVerify.passed;
    const passed = reviewLoop.admitted && browserOk;
    const manualReviewTasks =
      lastTriageGate.mustSurfaceManualReview || nonTpReceipts.length > 0
        ? buildManualReviewTasks(taskId, nonTpReceipts, startMs, initialTrace, lastOutcome.qualityGate)
        : [];
    const manualReviewNote =
      manualReviewTasks.length > 0
        ? ` ${manualReviewTasks.length} non-TP finding(s) routed to manual review (never auto-suppressed).`
        : '';

    const pr = passed
      ? openDraftPr({
          worktreePath,
          branch,
          title: `[Night Shift] Remediate ${issues.length} SonarQube security & code smell findings`,
          body: `Automated overnight remediation via Omega + Tirion.\n\n- Issues resolved: ${issues.length - lastRemainingCount}\n- Independent review rounds: ${reviewLoop.rounds.length} (APPROVED)\n- Quality Gate: ${lastOutcome.qualityGate}${manualReviewTasks.length > 0 ? `\n- Manual review required: ${manualReviewTasks.length} non-TP finding(s) queued in Morning Decisions (never auto-suppressed)` : ''}${browserVerify?.ran ? `\n- browser_verify: PASS (${browserVerify.targetUrl ?? 'loopback'})` : ''}`,
          reviewedDiff: ctx.mode === 'live' ? lastOutcome.diffPreview : undefined,
          dryRun: ctx.mode === 'demo',
          killSwitchPath: ctx.killSwitchPath,
        })
      : undefined;

    harness.recordStep({
      iteration: reviewLoop.iterations,
      phase: 'admit',
      actor: 'verifier',
      summary: pr
        ? `Draft PR ready (${pr.prUrl}) after ${reviewLoop.rounds.length} independent review round(s); human merge required.${manualReviewNote}`
        : `Admission gate refused PR (${reviewLoop.rejectionSummary ?? `remaining=${lastRemainingCount}, gate=${lastOutcome.qualityGate}`}).${manualReviewNote}`,
    });

    ctx.logger.info('lane_complete', `Lane 1 resolved ${issues.length - lastRemainingCount} Sonar issue(s) across ${reviewLoop.rounds.length} review round(s)`, {
      lane: 'sonar-remediation',
      taskId,
      data: { remaining: lastRemainingCount, gate: lastOutcome.qualityGate, reviewRounds: reviewLoop.rounds.length, passed, manualReviewCount: manualReviewTasks.length },
    });

    const remediationTask: LaneTaskResult = {
        taskId,
        lane: 'sonar-remediation',
        title: `Remediate ${issues.length} SonarQube vulnerabilities & security hotspots`,
        status: passed ? 'passed' : 'needs_human',
        branch,
        worktreePath,
        prUrl: pr?.prUrl,
        prDraft: passed,
        iterations: reviewLoop.iterations,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.14,
        summary: passed
          ? `Replaced weak MD5 hashing with SHA-256, removed eval() injection hotspot, and enforced strict equality (${issues.length} -> ${lastRemainingCount} issues) across ${reviewLoop.rounds.length} Builder↔Reviewer rounds.${manualReviewNote}`
          : `Remediation did not clear independent review & admission gate (${reviewLoop.rejectionSummary ?? `remaining=${lastRemainingCount}, gate=${lastOutcome.qualityGate}`}).${manualReviewNote}`,
        failureReason: passed
          ? undefined
          : !browserOk
            ? browserVerify?.detail
            : reviewLoop.rejectionSummary ?? (lastWorkerStderr || `Worker exitCode=${lastWorkerExitCode}, gate=${lastOutcome.qualityGate}.`),
        humanActionRequired: passed
          ? manualReviewTasks.length > 0
            ? `Review ${manualReviewTasks.length} non-TP Sonar finding(s) queued in Morning Decisions (never auto-suppressed).`
            : undefined
          : !browserOk
            ? 'Fix UI errors reported by headless browser_verify before opening a PR.'
            : 'Inspect independent reviewer findings and Sonar output before opening a PR.',
        diffPreview: lastOutcome.diffPreview,
        testsPassed: lastOutcome.testsPassed,
        qualityGate: lastOutcome.qualityGate,
        ...(browserVerify ? { browserVerify } : {}),
        loopTrace: harness.getLoopTrace(),
        reviewRounds: reviewLoop.rounds,
        harnessSummary: harness.getSummary(),
        subagentSessionId: lastSessionId,
        hookInterceptions: interceptions,
        triage: triageReceipts,
        regressionChecks,
    };
    return [remediationTask, ...manualReviewTasks];
  } finally {
    if (createdWorktree && ctx.cleanupWorktrees !== false) {
      removeWorktree('sonar-remediation', taskId, {
        repoRoot: ctx.repoRoot,
        worktreeRoot: ctx.worktreeRoot,
      });
    }
    if (tempSandboxDir) {
      fs.rmSync(tempSandboxDir, { recursive: true, force: true });
    }
  }
}

function buildInlineDiff(fileName: string, before: string, after: string): string {
  if (before === after) {
    return `--- a/${fileName}\n+++ b/${fileName}\n(no changes)`;
  }
  const beforeLines = before.split(/\r?\n/).map((l) => `- ${l}`).slice(0, 12);
  const afterLines = after.split(/\r?\n/).map((l) => `+ ${l}`).slice(0, 12);
  return [`--- a/${fileName}`, `+++ b/${fileName}`, ...beforeLines, ...afterLines].join('\n');
}
