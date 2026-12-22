import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import * as browserVerifyMod from '../src/sandbox/browser-verify.js';
import {
  detectChangedUiFiles,
  isUiFilePath,
  resolveHeadlessBrowser,
  resolveHtmlEntry,
  runBrowserVerify,
  verifyLaneUiChanges,
} from '../src/sandbox/browser-verify.js';
import * as tirionWorker from '../src/sandbox/tirion-worker.js';
import * as worktreeMod from '../src/sandbox/worktree.js';
import { SonarClient } from '../src/sonar/client.js';
import type { BrainHandsLoopEntry } from '../src/types.js';
import { runIssueToPrLane } from '../src/workflows/lanes/issue-to-pr.js';

const hasLocalBrowser = Boolean(resolveHeadlessBrowser());

describe('headless browser_verify sandbox', () => {
  it('detects UI file paths, parses diff previews, and resolves HTML entries safely', () => {
    expect(isUiFilePath('src/dashboard/public/app.js')).toBe(true);
    expect(isUiFilePath('src/components/Card.tsx')).toBe(true);
    expect(isUiFilePath('styles/main.css')).toBe(true);
    expect(isUiFilePath('src/dashboard/public/index.html')).toBe(true);
    expect(isUiFilePath('src/auth.ts')).toBe(false);
    expect(isUiFilePath('tests/ui/Card.test.tsx')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-bv-paths-'));
    const diff = [
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '--- a/public/styles.css',
      '+++ b/public/styles.css',
      '+++ b/public/app.js',
    ].join('\n');
    expect(detectChangedUiFiles(tmp, diff)).toEqual(['public/styles.css', 'public/app.js']);

    fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'public', 'index.html'), '<!doctype html><html><body>hi</body></html>', 'utf8');
    fs.writeFileSync(path.join(tmp, 'public', 'styles.css'), 'body { margin: 0; }', 'utf8');

    const entry = resolveHtmlEntry(tmp, ['public/styles.css']);
    expect(entry?.entryRelPath).toBe('index.html');
    expect(path.resolve(entry!.rootDir)).toBe(path.resolve(tmp, 'public'));

    expect(resolveHtmlEntry(tmp, ['public/styles.css'], '../escape.html')).toBeUndefined();
  });

  it('handles disabled, no_ui_changes, no_html_entry, and kill_switch_active cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-bv-skip-'));
    const disabled = await runBrowserVerify({
      worktreePath: tmp,
      lane: 'sonar-remediation',
      taskId: 't-disabled',
      enabled: false,
    });
    expect(disabled.ran).toBe(false);
    expect(disabled.passed).toBe(true);
    expect(disabled.skippedReason).toBe('disabled');

    const noUi = await runBrowserVerify({
      worktreePath: tmp,
      lane: 'sonar-remediation',
      taskId: 't-noui',
      diffPreview: '--- a/src/auth.ts\n+++ b/src/auth.ts',
    });
    expect(noUi.ran).toBe(false);
    expect(noUi.passed).toBe(true);
    expect(noUi.skippedReason).toBe('no_ui_changes');

    if (hasLocalBrowser) {
      const noHtml = await runBrowserVerify({
        worktreePath: tmp,
        lane: 'issue-to-pr',
        taskId: 't-nohtml',
        changedFiles: ['src/components/Widget.tsx'],
      });
      expect(noHtml.ran).toBe(false);
      expect(noHtml.passed).toBe(true);
      expect(noHtml.skippedReason).toBe('no_html_entry');
    }

    const ksPath = path.join(tmp, 'KILL_SWITCH');
    setKillSwitch(true, 'browser verify test', ksPath);
    try {
      const halted = await runBrowserVerify({
        worktreePath: tmp,
        lane: 'sonar-remediation',
        taskId: 't-ks',
        killSwitchPath: ksPath,
        force: true,
      });
      expect(halted.ran).toBe(false);
      expect(halted.passed).toBe(false);
      expect(halted.skippedReason).toBe('kill_switch_active');
    } finally {
      setKillSwitch(false, 'cleanup', ksPath);
    }
  });

  it.skipIf(!hasLocalBrowser)(
    'launches real headless Chrome/Edge via CDP, passes clean UI diffs with PNG screenshot, and catches console/runtime errors',
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-bv-real-'));
      const goodDir = path.join(tmp, 'good');
      const badDir = path.join(tmp, 'bad');
      const shotDir = path.join(tmp, 'shots');
      fs.mkdirSync(goodDir, { recursive: true });
      fs.mkdirSync(badDir, { recursive: true });

      fs.writeFileSync(
        path.join(goodDir, 'index.html'),
        '<!doctype html><html><head><title>Clean UI</title></head><body><main><h1>Night Shift OK</h1></main></body></html>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(badDir, 'index.html'),
        `<!doctype html><html><head><title>Broken UI</title></head><body><main>Broken</main><script>console.error('boom-console'); throw new Error('boom-runtime');</script></body></html>`,
        'utf8',
      );

      const goodRes = await runBrowserVerify({
        worktreePath: goodDir,
        lane: 'issue-to-pr',
        taskId: 'ui-pass-1',
        changedFiles: ['index.html'],
        screenshotDir: shotDir,
        timeoutMs: 20_000,
      });
      expect(goodRes.ran).toBe(true);
      expect(goodRes.passed).toBe(true);
      expect(goodRes.title).toBe('Clean UI');
      expect(goodRes.consoleErrors).toHaveLength(0);
      expect(goodRes.pageErrors).toHaveLength(0);
      expect(goodRes.failedRequests).toHaveLength(0);
      expect(goodRes.screenshotPath && fs.existsSync(goodRes.screenshotPath)).toBe(true);
      const pngMagic = fs.readFileSync(goodRes.screenshotPath!).subarray(0, 4);
      expect(Array.from(pngMagic)).toEqual([0x89, 0x50, 0x4e, 0x47]);

      const loopTrace: BrainHandsLoopEntry[] = [];
      const logger = new ShiftLogger(path.join(tmp, 'shift.log'));
      const badRes = await verifyLaneUiChanges({
        worktreePath: badDir,
        repoRoot: tmp,
        lane: 'sonar-remediation',
        taskId: 'ui-fail-1',
        diffPreview: '+++ b/index.html',
        logger,
        loopTrace,
        config: { enabled: true, screenshotDir: 'shots', timeoutMs: 20_000, failOnConsoleError: true },
      });
      expect(badRes.ran).toBe(true);
      expect(badRes.passed).toBe(false);
      expect(badRes.consoleErrors.some((e) => e.includes('boom-console'))).toBe(true);
      expect(badRes.pageErrors.some((e) => e.includes('boom-runtime'))).toBe(true);
      expect(loopTrace.some((e) => e.phase === 'verify' && e.summary.includes('FAILED'))).toBe(true);
    },
    30_000,
  );

  it('refuses draft PR admission in a lane when headless browser_verify fails', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-bv-lane-gate-'));
    fs.mkdirSync(path.join(tmp, '.github'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.github', 'issues.json'),
      JSON.stringify([{ number: 301, title: 'Fix dashboard CSS', body: 'UI fix', labels: ['night-shift'] }]),
      'utf8',
    );
    const logger = new ShiftLogger(path.join(tmp, 'shift.log'));
    const prSpy = vi.spyOn(worktreeMod, 'openDraftPr');
    vi.spyOn(tirionWorker, 'runTirionInSandbox').mockResolvedValue({
      sessionId: 'sess-bv-gate',
      status: 'succeeded',
      stdout: '{}',
      stderr: '',
      durationMs: 5,
      exitCode: 0,
      replay: {
        protocol: 'omega-subagent-session-replay/v0',
        id: 'rep-bv',
        sessionId: 'sess-bv-gate',
        generatedAt: new Date().toISOString(),
        status: 'succeeded',
        taskPreview: 'ui',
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
    vi.spyOn(browserVerifyMod, 'verifyLaneUiChanges').mockResolvedValue({
      ran: true,
      passed: false,
      uiFilesChanged: ['src/dashboard/public/app.js'],
      consoleErrors: ['Uncaught TypeError'],
      pageErrors: ['boom'],
      failedRequests: [],
      durationMs: 50,
      detail: 'Headless browser_verify FAILED (pageErrors=1).',
    });

    try {
      const results = await runIssueToPrLane({
        shiftId: 'shift-bv-gate',
        mode: 'demo',
        targetDir: tmp,
        repoRoot: tmp,
        worktreeRoot: path.join(tmp, 'wt'),
        checkpointDir: path.join(tmp, 'cp'),
        logger,
        sonarClient: new SonarClient({ token: '' }),
        tirionCommand: 'tirion',
        timeoutMs: 10_000,
      });
      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('needs_human');
      expect(results[0].prDraft).toBe(false);
      expect(results[0].browserVerify?.passed).toBe(false);
      expect(prSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
