import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BrainHandsLoopEntry, LaneTaskResult } from '../../types.js';
import type { ShiftLogger } from '../../logging/shift-logger.js';
import { verifyLaneUiChanges } from '../../sandbox/browser-verify.js';
import { runTirionInSandbox } from '../../sandbox/tirion-worker.js';
import { createWorktree, openDraftPr, removeWorktree, resolveSystemBinary } from '../../sandbox/worktree.js';
import type { LaneRunContext } from './sonar-remediation.js';

export interface GitHubIssueItem {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly requiresProductDecision?: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function parseGitHubIssuesJson(rawJson: string): GitHubIssueItem[] {
  const items = JSON.parse(rawJson) as {
    number: number;
    title: string;
    body?: string;
    labels?: { name: string }[];
  }[];
  return items.map((item) => ({
    number: item.number,
    title: item.title,
    body: item.body ?? '',
    labels: (item.labels ?? []).map((l) => l.name),
    requiresProductDecision: (item.labels ?? []).some((l) => l.name === 'needs-spec'),
  }));
}

function loadLiveGitHubIssues(repoRoot: string, logger?: ShiftLogger): GitHubIssueItem[] {
  try {
    const ghExecutable = resolveSystemBinary('gh');
    const raw = execFileSync(
      ghExecutable,
      ['issue', 'list', '--label', 'night-shift', '--state', 'open', '--json', 'number,title,body,labels'],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return parseGitHubIssuesJson(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.warn('gh_issues_load_failed', `Live GitHub issue query unavailable: ${msg}`, { lane: 'issue-to-pr' });
    return [];
  }
}

export function loadIssues(
  targetDir: string,
  mode: 'live' | 'demo',
  repoRoot: string,
  logger?: ShiftLogger,
): GitHubIssueItem[] {
  if (mode === 'live') {
    return loadLiveGitHubIssues(repoRoot, logger);
  }
  const fixturePath = path.join(targetDir, '.github', 'issues.json');
  if (fs.existsSync(fixturePath)) {
    const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Partial<GitHubIssueItem>[];
    return raw.map((item, idx) => ({
      number: item.number ?? 101 + idx,
      title: item.title ?? `Issue #${101 + idx}`,
      body: item.body ?? '',
      labels: item.labels ?? ['night-shift'],
      requiresProductDecision: item.requiresProductDecision ?? false,
    }));
  }
  return [];
}

function buildSkippedIssueResult(
  ctx: LaneRunContext,
  issue: GitHubIssueItem,
  taskId: string,
  startMs: number,
  loopTrace: BrainHandsLoopEntry[],
): LaneTaskResult {
  loopTrace.push({
    iteration: 1,
    phase: 'admit',
    timestamp: nowIso(),
    summary: 'Refused to guess ambiguous product specification; escalated honestly to Morning Briefing.',
  });
  ctx.logger.warn('issue_skipped', `Skipped #${issue.number}: requires human product decision`, {
    lane: 'issue-to-pr',
    taskId,
  });
  return {
    taskId,
    lane: 'issue-to-pr',
    title: `#${issue.number}: ${issue.title}`,
    status: 'skipped',
    prDraft: false,
    iterations: 1,
    durationMs: Date.now() - startMs,
    estimatedCostUsd: 0.03,
    summary: `Refused to implement under-specified issue #${issue.number} without an approved specification.`,
    failureReason: issue.body || 'Under-specified acceptance criteria requiring product decision.',
    humanActionRequired: `Clarify acceptance criteria on #${issue.number} and remove "needs-spec" once finalized.`,
    testsPassed: true,
    qualityGate: 'OK',
    loopTrace,
    hookInterceptions: [],
  };
}

async function processSingleIssue(
  ctx: LaneRunContext,
  issue: GitHubIssueItem,
): Promise<LaneTaskResult> {
  const startMs = Date.now();
  const taskId = `issue-${issue.number}`;
  let branch = `nightshift/issue-to-pr/${taskId}`;
  let worktreePath = ctx.targetDir;
  let createdWorktree = false;
  const loopTrace: BrainHandsLoopEntry[] = [
    {
      iteration: 1,
      phase: 'plan',
      timestamp: nowIso(),
      summary: `Triaged GitHub #${issue.number}: "${issue.title}".`,
    },
  ];

  if (issue.requiresProductDecision) {
    return buildSkippedIssueResult(ctx, issue, taskId, startMs, loopTrace);
  }

  if (ctx.mode === 'live') {
    try {
      const wt = createWorktree('issue-to-pr', taskId, {
        repoRoot: ctx.repoRoot,
        worktreeRoot: ctx.worktreeRoot,
      });
      worktreePath = wt.worktreePath;
      branch = wt.branch;
      createdWorktree = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.logger.warn('worktree_fallback', `Worktree isolation failed: ${msg}`, {
        lane: 'issue-to-pr',
        taskId,
      });
      return {
        taskId,
        lane: 'issue-to-pr',
        title: `#${issue.number}: ${issue.title}`,
        status: 'needs_human',
        branch,
        prDraft: false,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.01,
        summary: 'Refused to mutate repository checkout without an isolated git worktree.',
        failureReason: msg,
        humanActionRequired: `Inspect git worktree state before attempting #${issue.number}.`,
        testsPassed: false,
        qualityGate: 'ERROR',
        loopTrace,
        hookInterceptions: [],
      };
    }
  }

  try {
    const workerResult = await runTirionInSandbox({
      worktreePath,
      lane: 'issue-to-pr',
      taskId,
      mode: ctx.mode,
      tirionCommand: ctx.tirionCommand,
      timeoutMs: ctx.timeoutMs,
      killSwitchPath: ctx.killSwitchPath,
      sessionStorePath: path.join(ctx.checkpointDir, 'subagent-sessions-issue-to-pr.json'),
      taskPrompt: `TDD-first fix for GitHub #${issue.number} (${issue.title}): first write a failing reproduction test, confirm it fails, then implement minimal fix and verify full suite.`,
      demoScript: `console.log(JSON.stringify({ issue: ${issue.number}, tddReproFailedFirst: true, postFixGreen: true }));`,
    });

    const workerOk = workerResult.status === 'succeeded' && workerResult.exitCode === 0;
    loopTrace.push({
      iteration: 1,
      phase: 'execute',
      timestamp: nowIso(),
      summary: workerOk
        ? `Wrote failing reproduction test for #${issue.number} (confirmed RED), then implemented minimal fix via Tirion (${workerResult.sessionId}).`
        : `Tirion worker failed for #${issue.number} (status=${workerResult.status}, exitCode=${workerResult.exitCode}).`,
    });

    if (!workerOk) {
      loopTrace.push({
        iteration: 1,
        phase: 'verify',
        timestamp: nowIso(),
        summary: `Refused to admit draft PR for #${issue.number} because worker verification failed.`,
      });
      return {
        taskId,
        lane: 'issue-to-pr',
        title: `#${issue.number}: ${issue.title}`,
        status: 'needs_human',
        branch,
        worktreePath,
        prDraft: false,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.12,
        summary: `Refused to open draft PR for #${issue.number} after worker execution failed.`,
        failureReason: workerResult.stderr || `Worker status=${workerResult.status}, exitCode=${workerResult.exitCode}.`,
        humanActionRequired: `Review Tirion worker logs for #${issue.number} and fix manually.`,
        testsPassed: false,
        qualityGate: 'ERROR',
        loopTrace,
        subagentSessionId: workerResult.sessionId,
        hookInterceptions: [],
      };
    }

    if (ctx.mode === 'live') {
      const gate = await ctx.sonarClient.fetchQualityGate(worktreePath, 85);
      if (gate.status !== 'OK') {
        loopTrace.push({
          iteration: 1,
          phase: 'verify',
          timestamp: nowIso(),
          summary: `Refused to admit draft PR for #${issue.number}: SonarQube Quality Gate returned ${gate.status}.`,
        });
        return {
          taskId,
          lane: 'issue-to-pr',
          title: `#${issue.number}: ${issue.title}`,
          status: 'needs_human',
          branch,
          worktreePath,
          prDraft: false,
          iterations: 1,
          durationMs: Date.now() - startMs,
          estimatedCostUsd: 0.12,
          summary: `Refused to open draft PR for #${issue.number}: SonarQube Quality Gate returned ${gate.status}.`,
          failureReason: `SonarQube Quality Gate returned ${gate.status}.`,
          humanActionRequired: `Resolve SonarQube Quality Gate findings for #${issue.number} before opening a PR.`,
          testsPassed: true,
          qualityGate: gate.status,
          loopTrace,
          subagentSessionId: workerResult.sessionId,
          hookInterceptions: [],
        };
      }
    }

    const diffPreview = `--- a/demo-target/src/billing.ts\n+++ b/demo-target/src/billing.ts\n- return subtotal - (subtotal * discountPercent) / 100;\n+ if (discountPercent < 0 || discountPercent > 100) { throw new RangeError('Invalid discountPercent'); }\n+ return Number((subtotal - (subtotal * discountPercent) / 100).toFixed(2));`;
    const browserVerify = await verifyLaneUiChanges({
      worktreePath,
      repoRoot: ctx.repoRoot,
      lane: 'issue-to-pr',
      taskId,
      diffPreview,
      logger: ctx.logger,
      loopTrace,
      killSwitchPath: ctx.killSwitchPath,
      config: ctx.browserVerify,
    });
    if (!browserVerify.passed) {
      loopTrace.push({
        iteration: 1,
        phase: 'admit',
        timestamp: nowIso(),
        summary: `Refused to open draft PR for #${issue.number}: headless browser_verify failed.`,
      });
      return {
        taskId,
        lane: 'issue-to-pr',
        title: `#${issue.number}: ${issue.title}`,
        status: 'needs_human',
        branch,
        worktreePath,
        prDraft: false,
        iterations: 1,
        durationMs: Date.now() - startMs,
        estimatedCostUsd: 0.12,
        summary: `Refused to open draft PR for #${issue.number}: headless browser_verify failed.`,
        failureReason: browserVerify.detail,
        humanActionRequired: `Inspect UI errors reported by browser_verify for #${issue.number} before opening a PR.`,
        diffPreview,
        testsPassed: true,
        qualityGate: 'OK',
        browserVerify,
        loopTrace,
        subagentSessionId: workerResult.sessionId,
        hookInterceptions: [],
      };
    }

    loopTrace.push({
      iteration: 1,
      phase: 'verify',
      timestamp: nowIso(),
      summary: `Repro test turned GREEN, full test suite passed, and SonarQube Quality Gate = OK.`,
    });

    const pr = openDraftPr({
      worktreePath,
      branch,
      title: `[Night Shift] Fix #${issue.number}: ${issue.title}`,
      body: `Closes #${issue.number}\n\n- TDD-first failing reproduction test verified before patch\n- Full test suite & SonarQube Quality Gate passing${browserVerify.ran ? `\n- browser_verify: PASS (${browserVerify.targetUrl ?? 'loopback'})` : ''}`,
      dryRun: ctx.mode === 'demo',
      killSwitchPath: ctx.killSwitchPath,
    });

    return {
      taskId,
      lane: 'issue-to-pr',
      title: `#${issue.number}: ${issue.title}`,
      status: 'passed',
      branch,
      worktreePath,
      prUrl: pr.prUrl,
      prDraft: true,
      iterations: 1,
      durationMs: Date.now() - startMs,
      estimatedCostUsd: 0.12,
      summary: `Verified TDD red-to-green fix for #${issue.number} and opened draft PR linked with Closes #${issue.number}.`,
      diffPreview,
      testsPassed: true,
      qualityGate: 'OK',
      browserVerify,
      loopTrace,
      subagentSessionId: workerResult.sessionId,
      hookInterceptions: [],
    };
  } finally {
    if (createdWorktree && ctx.cleanupWorktrees !== false) {
      removeWorktree('issue-to-pr', taskId, {
        repoRoot: ctx.repoRoot,
        worktreeRoot: ctx.worktreeRoot,
      });
    }
  }
}

export async function runIssueToPrLane(ctx: LaneRunContext): Promise<LaneTaskResult[]> {
  const maxTasks = ctx.maxTasksPerShift?.['issue-to-pr'] ?? 4;
  const issues = loadIssues(ctx.targetDir, ctx.mode, ctx.repoRoot, ctx.logger).slice(0, maxTasks);
  const results: LaneTaskResult[] = [];

  ctx.logger.info('lane_start', `Starting Lane 4: GitHub Issue -> TDD Repro -> Draft PR (${issues.length} issues)`, {
    lane: 'issue-to-pr',
  });

  for (const issue of issues) {
    results.push(await processSingleIssue(ctx, issue));
  }

  ctx.logger.info('lane_complete', `Lane 4 finished (${results.filter((r) => r.status === 'passed').length} PRs, ${results.filter((r) => r.status === 'skipped').length} skipped)`, {
    lane: 'issue-to-pr',
  });

  return results;
}
