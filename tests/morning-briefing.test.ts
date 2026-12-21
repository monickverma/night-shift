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
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('Remediate <script>');
    expect(md).toContain('NO_MAIN_PUSH');
    expect(md).toContain('NEEDS_HUMAN');
    expect(json.standupScript).toContain('Good morning');
  });
});
