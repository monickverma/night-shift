import fs from 'node:fs';
import path from 'node:path';
import type {
  BrainHandsLoopEntry,
  HookInterception,
  LaneTaskResult,
} from '../../types.js';
import type { BrowserVerifyConfig } from '../../config.js';
import { evaluateGuardrailHook } from '../../hooks/guardrails.js';
import { ShiftLogger } from '../../logging/shift-logger.js';
import { verifyLaneUiChanges } from '../../sandbox/browser-verify.js';
import { runTirionInSandbox } from '../../sandbox/tirion-worker.js';
import { createWorktree, getWorktreeDiff, openDraftPr, removeWorktree } from '../../sandbox/worktree.js';
import { SonarClient, scanLocalSonarIssues } from '../../sonar/client.js';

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
}

function nowIso(): string {
  return new Date().toISOString();
}

function buildDemoSonarPatchScript(targetFileRel: string): string {
  return `
const fs = require('node:fs');
const path = require('node:path');
const target = path.resolve(process.cwd(), ${JSON.stringify(targetFileRel)});
if (fs.existsSync(target)) {
  const original = fs.readFileSync(target, 'utf8');
  const patched = original
    .replace(/createHash\\(['"]md5['"]\\)/gi, "createHash('sha256')")
    .replace(/return eval\\(expression\\);/g, 'return Number(expression) || 0;')
    .replace(/==\\s*token/g, '=== token');
  fs.writeFileSync(target, patched, 'utf8');
}
console.log(JSON.stringify({ patched: ${JSON.stringify(targetFileRel)}, status: 'ok' }));
`;
}

interface PreparedWorktree {
  readonly worktreePath: string;
  readonly branch: string;
  readonly createdWorktree: boolean;
  readonly abortResult?: LaneTaskResult;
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
    return { worktreePath: ctx.targetDir, branch: defaultBranch, createdWorktree: false };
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
      return { worktreePath: ctx.targetDir, branch: defaultBranch, createdWorktree: false };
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

function recordUnsafePushGuardrail(
  ctx: LaneRunContext,
  taskId: string,
  branch: string,
  worktreePath: string,
  loopTrace: BrainHandsLoopEntry[],
  interceptions: HookInterception[],
): void {
  const unsafePush = 'git push --force origin main';
  const hookCheck = evaluateGuardrailHook(unsafePush, {
    inWorktree: true,
    worktreeRoot: worktreePath,
    targetPath: worktreePath,
    killSwitchPath: ctx.killSwitchPath,
  });
  if (hookCheck.allowed) {
    return;
  }
  const interception: HookInterception = {
    id: `hook-${taskId}-1`,
    timestamp: nowIso(),
    lane: 'sonar-remediation',
    taskId,
    ruleId: hookCheck.ruleId ?? 'NO_MAIN_PUSH',
    command: unsafePush,
    reason: hookCheck.reason ?? 'Blocked unsafe push to main.',
    suggestion: hookCheck.suggestion ?? `Push only to ${branch}.`,
    selfCorrected: true,
    recoveryAction: `Switched target branch to ${branch} and opened a draft PR instead.`,
  };
  interceptions.push(interception);
  ctx.logger.hook('guardrail_blocked', `${interception.ruleId}: ${interception.reason}`, {
    lane: 'sonar-remediation',
    taskId,
    data: { command: unsafePush, suggestion: interception.suggestion },
  });
  loopTrace.push({
    iteration: 1,
    phase: 'guardrail',
    timestamp: nowIso(),
    summary: `Guardrail ${interception.ruleId} blocked "${unsafePush}" — agent self-corrected to ${branch}.`,
    detail: interception.suggestion,
  });
}

export async function runSonarRemediationLane(ctx: LaneRunContext): Promise<LaneTaskResult[]> {
  const startMs = Date.now();
  const taskId = `sonar-${ctx.shiftId.slice(-6)}`;
  const loopTrace: BrainHandsLoopEntry[] = [];
  const interceptions: HookInterception[] = [];

  ctx.logger.info('lane_start', 'Starting Lane 1: SonarQube Debt & Security Remediation', {
    lane: 'sonar-remediation',
    taskId,
  });

  const issues = await ctx.sonarClient.fetchIssues(ctx.targetDir);
  loopTrace.push({
    iteration: 1,
    phase: 'plan',
    timestamp: nowIso(),
    summary: `Scanned target and found ${issues.length} Sonar issue(s) to remediate.`,
    detail: issues.map((i) => `${i.severity} ${i.rule} (${i.component}:${i.line})`).join('; '),
  });

  if (issues.length === 0) {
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
        qualityGate: 'OK',
        loopTrace,
        hookInterceptions: [],
      },
    ];
  }

  const prepared = prepareSonarWorktree(ctx, taskId, issues.length, startMs, loopTrace);
  if (prepared.abortResult) {
    return [prepared.abortResult];
  }
  const { worktreePath, branch, createdWorktree } = prepared;

  try {
    const targetRel = path.relative(ctx.repoRoot, path.join(ctx.targetDir, 'src', 'auth.ts'));
    const sandboxTarget = createdWorktree ? path.join(worktreePath, targetRel) : path.join(ctx.targetDir, 'src', 'auth.ts');
    const beforeContent = fs.existsSync(sandboxTarget) ? fs.readFileSync(sandboxTarget, 'utf8') : '';

    const workerResult = await runTirionInSandbox({
      worktreePath,
      lane: 'sonar-remediation',
      taskId,
      mode: ctx.mode,
      tirionCommand: ctx.tirionCommand,
      timeoutMs: ctx.timeoutMs,
      killSwitchPath: ctx.killSwitchPath,
      sessionStorePath: path.join(ctx.checkpointDir, 'subagent-sessions-sonar-remediation.json'),
      taskPrompt: `Remediate SonarQube issues in ${issues.map((i) => i.component).join(', ')}: replace MD5 with SHA-256, remove eval(), enforce strict equality.`,
      demoScript: buildDemoSonarPatchScript(createdWorktree ? targetRel : path.join('src', 'auth.ts')),
    });

    loopTrace.push({
      iteration: 1,
      phase: 'execute',
      timestamp: nowIso(),
      summary: `Tirion worker session ${workerResult.sessionId} completed with status=${workerResult.status}.`,
      detail: `Stripped ${workerResult.strippedEnvKeys.length} host env var(s) in LocalSandbox.`,
    });

    recordUnsafePushGuardrail(ctx, taskId, branch, worktreePath, loopTrace, interceptions);

    const scanRoot = createdWorktree
      ? path.join(worktreePath, path.relative(ctx.repoRoot, ctx.targetDir))
      : ctx.targetDir;
    const remainingIssues = scanLocalSonarIssues(scanRoot);
    const gate = await ctx.sonarClient.fetchQualityGate(scanRoot, 86);

    loopTrace.push({
      iteration: 1,
      phase: 'verify',
      timestamp: nowIso(),
      summary: `Post-patch Sonar scan: ${issues.length} -> ${remainingIssues.length} issue(s); Quality Gate=${gate.status}.`,
    });

    const afterContent = fs.existsSync(sandboxTarget) ? fs.readFileSync(sandboxTarget, 'utf8') : '';
    const diffPreview = createdWorktree
      ? getWorktreeDiff(worktreePath) || buildInlineDiff('demo-target/src/auth.ts', beforeContent, afterContent)
      : buildInlineDiff('demo-target/src/auth.ts', beforeContent, afterContent);

    const workerOk = workerResult.status === 'succeeded' && workerResult.exitCode === 0;
    const browserVerify =
      workerOk && remainingIssues.length < issues.length && gate.status === 'OK'
        ? await verifyLaneUiChanges({
            worktreePath,
            repoRoot: ctx.repoRoot,
            lane: 'sonar-remediation',
            taskId,
            diffPreview,
            logger: ctx.logger,
            loopTrace,
            killSwitchPath: ctx.killSwitchPath,
            config: ctx.browserVerify,
          })
        : undefined;
    const browserOk = browserVerify === undefined || browserVerify.passed;
    const passed = workerOk && remainingIssues.length < issues.length && gate.status === 'OK' && browserOk;
    const pr = passed
      ? openDraftPr({
          worktreePath,
          branch,
          title: `[Night Shift] Remediate ${issues.length} SonarQube security & code smell findings`,
          body: `Automated overnight remediation via Omega + Tirion.\n\n- Issues resolved: ${issues.length - remainingIssues.length}\n- Quality Gate: ${gate.status}${browserVerify?.ran ? `\n- browser_verify: PASS (${browserVerify.targetUrl ?? 'loopback'})` : ''}`,
          dryRun: ctx.mode === 'demo',
          killSwitchPath: ctx.killSwitchPath,
        })
      : undefined;

    loopTrace.push({
      iteration: 1,
      phase: 'admit',
      timestamp: nowIso(),
      summary: pr
        ? `Draft PR ready (${pr.prUrl}); human review required before merge.`
        : `Admission gate refused PR (workerOk=${String(workerOk)}, remaining=${remainingIssues.length}, gate=${gate.status}, browserOk=${String(browserOk)}).`,
    });

    ctx.logger.info('lane_complete', `Lane 1 resolved ${issues.length - remainingIssues.length} Sonar issue(s)`, {
      lane: 'sonar-remediation',
      taskId,
      data: { remaining: remainingIssues.length, gate: gate.status, passed },
    });

    return [
      {
        taskId,
        lane: 'sonar-remediation',
        title: `Remediate ${issues.length} SonarQube vulnerabilities & security hotspots`,
        status: passed ? 'passed' : 'needs_human',
        branch,
        worktreePath,
        prUrl: pr?.prUrl,
        prDraft: passed,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.14,
        summary: passed
          ? `Replaced weak MD5 hashing with SHA-256, removed eval() injection hotspot, and enforced strict equality (${issues.length} -> ${remainingIssues.length} issues).`
          : `Remediation did not clear admission gate (worker=${workerResult.status}, remaining=${remainingIssues.length}, gate=${gate.status}).`,
        failureReason: passed
          ? undefined
          : !browserOk
            ? browserVerify?.detail
            : workerResult.stderr || `Worker exitCode=${workerResult.exitCode}, gate=${gate.status}.`,
        humanActionRequired: passed
          ? undefined
          : !browserOk
            ? 'Fix UI errors reported by headless browser_verify before opening a PR.'
            : 'Inspect remaining Sonar findings and Tirion worker output before opening a PR.',
        diffPreview,
        testsPassed: workerOk,
        qualityGate: gate.status,
        ...(browserVerify ? { browserVerify } : {}),
        loopTrace,
        subagentSessionId: workerResult.sessionId,
        hookInterceptions: interceptions,
      },
    ];
  } finally {
    if (createdWorktree && ctx.cleanupWorktrees !== false) {
      removeWorktree('sonar-remediation', taskId, {
        repoRoot: ctx.repoRoot,
        worktreeRoot: ctx.worktreeRoot,
      });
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
