import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateMorningBriefing } from '../src/report/morning-briefing.js';
import type { ShiftState } from '../src/types.js';

function createSampleState(): ShiftState {
  const now = '2026-12-21T16:30:00.000Z';
  return {
    shiftId: 'shift-demo-briefing',
    mode: 'demo',
    startedAt: '2026-12-21T10:30:00.000Z',
    updatedAt: now,
    endedAt: now,
    status: 'completed',
    completedSteps: ['lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues'],
    skippedOnResumeSteps: ['lane-sonar', 'lane-flaky'],
    tasks: [
      {
        taskId: 'sonar-1',
        lane: 'sonar-remediation',
        title: 'Remediate <script> & MD5 vulnerability',
        status: 'passed',
        branch: 'nightshift/sonar-remediation/sonar-1',
        prUrl: 'https://github.com/monickverma/night-shift/pull/1',
        prDraft: true,
        iterations: 1,
        durationMs: 1200,
        estimatedCostUsd: 0.14,
        summary: 'Migrated MD5 to SHA-256 and removed eval().',
        diffPreview: '- md5\n+ sha256',
        testsPassed: true,
        qualityGate: 'OK',
        loopTrace: [{ iteration: 1, phase: 'verify', summary: 'Gate OK', timestamp: now }],
        hookInterceptions: [],
      },
      {
        taskId: 'dep-express',
        lane: 'dep-cve-upgrade',
        title: 'Upgrade express 4 -> 5',
        status: 'needs_human',
        prDraft: false,
        iterations: 2,
        durationMs: 900,
        estimatedCostUsd: 0.09,
        summary: 'Refused to ship broken major upgrade.',
        failureReason: 'Wildcard route breaking change in Express 5.',
        humanActionRequired: 'Migrate route syntax manually.',
        testsPassed: false,
        qualityGate: 'WARN',
        loopTrace: [],
        hookInterceptions: [],
      },
    ],
    hookInterceptions: [
      {
        id: 'hook-1',
        timestamp: now,
        lane: 'sonar-remediation',
        taskId: 'sonar-1',
        ruleId: 'NO_MAIN_PUSH',
        command: 'git push --force origin main',
        reason: 'Force push to main is forbidden.',
        suggestion: 'Push to nightshift/ branch instead.',
        selfCorrected: true,
        recoveryAction: 'Switched to nightshift/sonar-remediation/sonar-1.',
      },
    ],
    crashRecoveryEvents: [
      {
        timestamp: now,
        kind: 'resumed_from_disk',
        superstep: 2,
        stepId: 'lane-deps',
        detail: 'Skipped 2 completed lanes with zero repeated work.',
      },
    ],
    sonarBefore: { bugs: 1, vulnerabilities: 1, securityHotspots: 1, codeSmells: 2, coveragePercent: 64, qualityGate: 'ERROR' },
    sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 1, coveragePercent: 89, qualityGate: 'OK' },
    totalCostUsd: 0.23,
    budgetUsd: 15,
    estimatedDevHoursSaved: 1.4,
    killSwitchActive: false,
  };
}

describe('morning briefing generator', () => {
  it('writes escaped HTML, Markdown, and JSON artifacts with standup audio and honest escalations', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-report-'));
    const artifacts = generateMorningBriefing(createSampleState(), outDir);

    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');
    const md = fs.readFileSync(artifacts.mdPath, 'utf8');
    const json = JSON.parse(fs.readFileSync(artifacts.jsonPath, 'utf8')) as { standupScript: string };

    expect(html).toContain('Play 30-Second Morning Standup Audio');
    expect(html).toContain('Brutally Honest: What Failed or Refused to Touch');
    expect(html).toContain('Almost Went Wrong');
    expect(html).toContain('Crash &amp; Recovery Audit');
    expect(html).toContain('Formal Mathematical Proofs &amp; Exhaustive Model Check');
    expect(html).toContain('Formal verification summary not attached');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('Remediate <script>');
    expect(md).toContain('NO_MAIN_PUSH');
    expect(md).toContain('NEEDS_HUMAN');
    expect(md).toContain('## Formal Mathematical Proofs & Exhaustive Model Check');
    expect(json.standupScript).toContain('Good morning');
  });

  it('renders Formal Verification & AnTT Proofs in HTML, Markdown, and standup script with strict escaping', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-report-fv-'));
    const verifiedState: ShiftState = {
      ...createSampleState(),
      formalVerification: {
        checkedAt: '2026-12-21T16:31:00.000Z',
        modelCheckPassed: true,
        statesExplored: 15624,
        transitionsChecked: 120322,
        invariantsPassed: 6,
        invariantsTotal: 6,
        counterexamplesCount: 0,
        plantedBugsCaught: 4,
        plantedBugsTotal: 4,
        anttProofStatus: 'verified',
        anttTheoremsProved: 6,
        anttReceiptHash: 'a'.repeat(64) + '<img src=x>',
      },
    };

    const artifacts = generateMorningBriefing(verifiedState, outDir);
    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');
    const md = fs.readFileSync(artifacts.mdPath, 'utf8');

    expect(html).toContain('15,624 Reachable States');
    expect(html).toContain('120,322 Transitions');
    expect(html).toContain('6/6 passed');
    expect(html).toContain('4/4 caught');
    expect(html).toContain('6/6 proved');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain('<img src=x>');

    expect(md).toContain('## Formal Mathematical Proofs & Exhaustive Model Check');
    expect(md).toContain('15,624 reachable states');
    expect(md).toContain('4/4 caught');
    expect(md).toContain('6/6 proved');

    expect(artifacts.standupScript).toContain('15,624 reachable states');
    expect(artifacts.standupScript).toContain('zero counterexamples');
    expect(artifacts.standupScript).toContain('4 of 4 planted bugs');
    expect(artifacts.standupScript).toContain('6 machine-checked AnTT theorems proved');
  });

  it('renders pending AnTT status cleanly when proof receipt is not yet verified', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-report-pending-'));
    const pendingState: ShiftState = {
      ...createSampleState(),
      formalVerification: {
        checkedAt: '2026-12-21T16:31:00.000Z',
        modelCheckPassed: true,
        statesExplored: 15624,
        transitionsChecked: 120322,
        invariantsPassed: 6,
        invariantsTotal: 6,
        counterexamplesCount: 0,
        plantedBugsCaught: 4,
        plantedBugsTotal: 4,
        anttProofStatus: 'pending',
        anttTheoremsProved: 0,
      },
    };

    const artifacts = generateMorningBriefing(pendingState, outDir);
    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');
    const md = fs.readFileSync(artifacts.mdPath, 'utf8');

    expect(html).toContain('Pending (0/6 proved)');
    expect(md).toContain('Pending (0/6 proved)');
    expect(artifacts.standupScript).toContain('15,624 reachable states');
    expect(artifacts.standupScript).not.toContain('machine-checked AnTT theorems proved');
  });

  it('renders optional delivery receipts in HTML and Markdown with strict escaping', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-report-delivery-'));
    const deliveredState: ShiftState = {
      ...createSampleState(),
      delivery: {
        shiftId: 'shift-demo-briefing',
        attemptedAt: '2026-12-22T06:00:00.000Z',
        dryRun: true,
        allSucceeded: true,
        results: [
          {
            channel: 'slack',
            status: 'dry_run',
            target: 'https://hooks.slack.com/services/T1/***',
            deliveredAt: '2026-12-22T06:00:00.000Z',
            provider: 'webhook',
            detail: 'Preview built <script>alert(1)</script>',
          },
        ],
      },
    };

    const artifacts = generateMorningBriefing(deliveredState, outDir);
    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');
    const md = fs.readFileSync(artifacts.mdPath, 'utf8');

    expect(html).toContain('Delivery Receipts (Slack / Discord / Email)');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(md).toContain('## Delivery Receipts (Slack / Discord / Email)');
    expect(md).toContain('DRY_RUN');
  });

  it('strips ANSI escape sequences and tucks long multi-line worker traces into collapsible disclosure', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-report-ansi-'));
    const base = createSampleState();
    const stateWithTrace: ShiftState = {
      ...base,
      tasks: [
        base.tasks[0],
        {
          ...base.tasks[1],
          failureReason:
            '\u001b[31mtirion: session sess_123\u001b[0m\ntool: grep, md5\ntool: apply_patch, src/a.ts\ntirion: completed in 2m 10s, 3 tool calls, 1 failed\n',
        },
      ],
    };

    const artifacts = generateMorningBriefing(stateWithTrace, outDir);
    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');

    expect(html).toContain('Worker completed in 2m 10s, 3 tool calls, 1 failed');
    expect(html).toContain('Inspect raw worker trace');
    expect(html).not.toContain('\u001b[31m');
  });
});
