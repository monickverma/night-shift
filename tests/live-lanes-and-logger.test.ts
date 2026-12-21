import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ShiftLogger, logHuman, logJson } from '../src/logging/shift-logger.js';
import { SonarClient } from '../src/sonar/client.js';
import { loadAdvisories, parseNpmAuditJson } from '../src/workflows/lanes/dep-cve-upgrade.js';
import { runFlakyCoverageLane, runLiveVitestStressCheck } from '../src/workflows/lanes/flaky-coverage.js';
import { loadIssues, parseGitHubIssuesJson } from '../src/workflows/lanes/issue-to-pr.js';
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
});
