import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ShiftLogger, logHuman, logJson } from '../src/logging/shift-logger.js';
import * as tirionWorker from '../src/sandbox/tirion-worker.js';
import * as worktreeMod from '../src/sandbox/worktree.js';
import { SonarClient } from '../src/sonar/client.js';
import { loadAdvisories, parseNpmAuditJson, runDepCveUpgradeLane } from '../src/workflows/lanes/dep-cve-upgrade.js';
import { runFlakyCoverageLane, runLiveVitestStressCheck } from '../src/workflows/lanes/flaky-coverage.js';
import { loadIssues, parseGitHubIssuesJson, runIssueToPrLane } from '../src/workflows/lanes/issue-to-pr.js';
import { runSonarRemediationLane } from '../src/workflows/lanes/sonar-remediation.js';

describe('live lane parsers and ShiftLogger', () => {
  it('parses npm audit JSON advisories including severity and semver-major flags', () => {
    const raw = JSON.stringify({
      vulnerabilities: {
        esbuild: { severity: 'moderate', range: '<=0.24.2', fixAvailable: true },
        express: {
          severity: 'high',
          range: '4.x',
          fixAvailable: { version: '5.1.0', isSemVerMajor: true },
        },
        tinypool: { severity: 'critical', range: '<=2.1.1' },
      },
    });
    const parsed = parseNpmAuditJson(raw);
    expect(parsed).toHaveLength(3);
    expect(parsed[0].severity).toBe('MODERATE');
    expect(parsed[1].breakingMajor).toBe(true);
    expect(parsed[1].targetVersion).toBe('5.1.0');
    expect(parsed[2].severity).toBe('CRITICAL');

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-advisories-'));
    expect(loadAdvisories(emptyDir, 'demo', emptyDir)).toEqual([]);
    expect(loadAdvisories(emptyDir, 'live', emptyDir)).toEqual([]);
  });

  it('parses GitHub issue JSON and detects needs-spec escalations', () => {
    const raw = JSON.stringify([
      { number: 42, title: 'Fix edge case', body: 'Details', labels: [{ name: 'night-shift' }] },
      { number: 43, title: 'Ambiguous FX', labels: [{ name: 'night-shift' }, { name: 'needs-spec' }] },
    ]);
    const parsed = parseGitHubIssuesJson(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].requiresProductDecision).toBe(false);
    expect(parsed[1].requiresProductDecision).toBe(true);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-issues-'));
    expect(loadIssues(emptyDir, 'demo', emptyDir)).toEqual([]);
    expect(loadIssues(emptyDir, 'live', emptyDir)).toEqual([]);
  });

  it('logs structured JSON, human messages, warnings, errors, and notifies subscribers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-logger-'));
    const logPath = path.join(dir, 'shift.log');
    const logger = new ShiftLogger(logPath);
    expect(logger.readEntries()).toEqual([]);

    const received: string[] = [];
    const unsubscribe = logger.subscribe((entry) => received.push(entry.event));
    logger.warn('warn_evt', 'Warning message', { lane: 'dep-cve-upgrade', taskId: 't1' });
    logger.error('err_evt', 'Error message');
    unsubscribe();
    logJson({ event: 'json_evt', message: 'Structured json' }, logPath);
    logHuman('Human readable note', logPath);

    expect(received).toEqual(['warn_evt', 'err_evt']);
    const entries = logger.readEntries();
    expect(entries.length).toBeGreaterThanOrEqual(4);
    expect(entries.some((e) => e.event === 'warn_evt' && e.level === 'WARN')).toBe(true);
    expect(entries.some((e) => e.event === 'err_evt' && e.level === 'ERROR')).toBe(true);
  });

  it('tracks passing and failing live Vitest stress check runs cleanly', () => {
    const clean = runLiveVitestStressCheck(process.cwd(), 3, () => undefined);
    expect(clean.totalRuns).toBe(3);
    expect(clean.passedRuns).toBe(3);
    expect(clean.lastError).toBeUndefined();

    let count = 0;
    const flaky = runLiveVitestStressCheck(process.cwd(), 3, () => {
      count += 1;
      if (count === 2) {
        throw new Error('intermittent timeout');
      }
    });
    expect(flaky.passedRuns).toBe(2);
    expect(flaky.lastError).toContain('intermittent timeout');
  });

  it('preserves multiline messages and literal JSON markers in ShiftLogger and logs live loader warnings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-log-edge-'));
    const logPath = path.join(dir, 'edge.log');
    const logger = new ShiftLogger(logPath);

    logger.subscribe(() => {
      throw new Error('broken listener should not crash logger');
    });
    logger.info('multiline_evt', 'line1\nline2 | JSON=fake');

    const entries = logger.readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe('multiline_evt');
    expect(entries[0].message).toContain('line1\nline2 | JSON=fake');

    // Live loaders should log structured warnings instead of silently swallowing errors
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-live-warn-'));
    expect(loadAdvisories(emptyDir, 'live', emptyDir, logger)).toEqual([]);
    expect(loadIssues(emptyDir, 'live', emptyDir, logger)).toEqual([]);
    const afterWarnings = logger.readEntries();
    expect(afterWarnings.some((e) => e.event === 'npm_audit_failed' || e.event === 'gh_issues_load_failed')).toBe(true);
  });

  it('refuses to mutate checkout in live mode when isolated worktree creation fails', async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-nongit-'));
    const srcDir = path.join(nonGitDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, 'vuln.ts'),
      "import crypto from 'node:crypto';\nexport const h = (x: string) => crypto.createHash('md5').update(x).digest('hex');\n",
      'utf8',
    );
    const logger = new ShiftLogger(path.join(nonGitDir, 'shift.log'));
    const ctx = {
      shiftId: 'shift-live-guard',
      mode: 'live' as const,
      targetDir: nonGitDir,
      repoRoot: nonGitDir,
      worktreeRoot: path.join(nonGitDir, 'wt'),
      checkpointDir: path.join(nonGitDir, 'cp'),
      logger,
      sonarClient: new SonarClient({ token: '' }),
      tirionCommand: 'tirion',
      timeoutMs: 10_000,
    };

    const sonarResults = await runSonarRemediationLane(ctx);
    expect(sonarResults).toHaveLength(1);
    expect(sonarResults[0].status).toBe('needs_human');
    expect(sonarResults[0].prDraft).toBe(false);
    expect(sonarResults[0].qualityGate).toBe('ERROR');

    const flakyResults = await runFlakyCoverageLane(ctx);
    expect(flakyResults).toHaveLength(1);
    expect(flakyResults[0].status).toBe('needs_human');
    expect(flakyResults[0].prDraft).toBe(false);
    expect(flakyResults[0].testsPassed).toBe(false);

    // Clean directory with 0 Sonar issues returns clean passed result with prDraft=false
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-clean-'));
    const cleanResults = await runSonarRemediationLane({ ...ctx, mode: 'demo', targetDir: cleanDir });
    expect(cleanResults[0].status).toBe('passed');
    expect(cleanResults[0].prDraft).toBe(false);
  });

  it('caps dep-cve-upgrade and issue-to-pr tasks per maxTasksPerShift config', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-cap-'));
    fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'audit-fixture.json'),
      JSON.stringify([
        { packageName: 'pkg-a', currentVersion: '1.0.0', targetVersion: '1.0.1', cve: 'CVE-1', severity: 'HIGH', breakingMajor: false },
        { packageName: 'pkg-b', currentVersion: '1.0.0', targetVersion: '1.0.1', cve: 'CVE-2', severity: 'HIGH', breakingMajor: false },
      ]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, '.github', 'issues.json'),
      JSON.stringify([
        { number: 201, title: 'Issue 1', body: 'b1', labels: ['night-shift'] },
        { number: 202, title: 'Issue 2', body: 'b2', labels: ['night-shift'] },
      ]),
      'utf8',
    );
    const logger = new ShiftLogger(path.join(dir, 'shift.log'));
    const ctx = {
      shiftId: 'shift-cap-1',
      mode: 'demo' as const,
      targetDir: dir,
      repoRoot: dir,
      worktreeRoot: path.join(dir, 'wt'),
      checkpointDir: path.join(dir, 'cp'),
      logger,
      sonarClient: new SonarClient({ token: '' }),
      tirionCommand: 'tirion',
      timeoutMs: 10_000,
      maxTasksPerShift: { 'dep-cve-upgrade': 1, 'issue-to-pr': 1 },
    };

    const deps = await runDepCveUpgradeLane(ctx);
    expect(deps).toHaveLength(1);
    expect(deps[0].taskId).toContain('pkg-a');

    const issues = await runIssueToPrLane(ctx);
    expect(issues).toHaveLength(1);
    expect(issues[0].taskId).toBe('issue-201');
  });

  it('refuses PR admission in live mode when SonarQube Quality Gate returns ERROR', async () => {
    const mockSonar = new SonarClient({ token: '' });
    vi.spyOn(mockSonar, 'fetchIssues').mockResolvedValue([
      {
        key: 'k1',
        rule: 'typescript:S4790',
        severity: 'CRITICAL',
        type: 'VULNERABILITY',
        component: 'src/auth.ts',
        line: 3,
        message: 'Weak MD5 hash',
      },
    ]);
    vi.spyOn(mockSonar, 'fetchQualityGate').mockResolvedValue({
      status: 'ERROR',
      source: 'local-analyzer',
      projectKey: 'monickverma_night-shift',
      conditions: [{ metricKey: 'vulnerabilities', status: 'ERROR', actualValue: '1' }],
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-live-gate-'));
    const wtDir = path.join(dir, 'fake-wt');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.ts'),
      "import crypto from 'node:crypto';\nexport function hashPw(p: string) {\n  return crypto.createHash('md5').update(p).digest('hex');\n}\n",
      'utf8',
    );
    fs.mkdirSync(path.join(wtDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, 'src', 'auth.ts'),
      "import crypto from 'node:crypto';\nexport function hashPw(p: string) {\n  return crypto.createHash('md5').update(p).digest('hex');\n}\n",
      'utf8',
    );
    const logger = new ShiftLogger(path.join(dir, 'shift.log'));

    vi.spyOn(worktreeMod, 'createWorktree').mockImplementation((lane, taskId) => ({
      lane,
      taskId,
      branch: `nightshift/${lane}/${taskId}`,
      worktreePath: wtDir,
      baseRef: 'HEAD',
    }));
    vi.spyOn(worktreeMod, 'removeWorktree').mockImplementation(() => undefined);
    const prSpy = vi.spyOn(worktreeMod, 'openDraftPr');
    vi.spyOn(tirionWorker, 'runTirionInSandbox').mockResolvedValue({
      sessionId: 'sess-gate-test',
      status: 'succeeded',
      stdout: '{}',
      stderr: '',
      durationMs: 12,
      exitCode: 0,
      replay: {
        protocol: 'omega-subagent-session-replay/v0',
        id: 'rep-1',
        sessionId: 'sess-gate-test',
        generatedAt: new Date().toISOString(),
        status: 'succeeded',
        taskPreview: 'test',
        profile: { id: 'p', name: 'p', runtime: 'code-agent' },
        budget: { maxDurationMs: 1000, constraints: [], constrained: false },
        timeline: [],
        transcript: {
          available: true,
          stdoutPreview: '',
          stderrPreview: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          truncated: false,
          complete: true,
        },
        findings: [],
        summary: 'ok',
      },
      strippedEnvKeys: [],
    });

    const ctx = {
      shiftId: 'shift-gate-err',
      mode: 'live' as const,
      targetDir: dir,
      repoRoot: dir,
      worktreeRoot: path.join(dir, 'wt'),
      checkpointDir: path.join(dir, 'cp'),
      logger,
      sonarClient: mockSonar,
      tirionCommand: 'tirion',
      timeoutMs: 10_000,
    };

    try {
      const results = await runSonarRemediationLane(ctx);
      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('needs_human');
      expect(results[0].prDraft).toBe(false);
      expect(results[0].qualityGate).toBe('ERROR');
      expect(prSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
