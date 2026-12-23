import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildLedger, verifyLedger } from '../src/report/ledger.js';
import { generateMorningBriefing } from '../src/report/morning-briefing.js';
import type { ShiftState } from '../src/types.js';

const tempDirs: string[] = [];

function sampleState(): ShiftState {
  return {
    shiftId: 'shift-demo-ledger',
    mode: 'demo',
    startedAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:05:00.000Z',
    endedAt: '2026-12-23T00:05:00.000Z',
    status: 'completed',
    completedSteps: ['lane-sonar'],
    skippedOnResumeSteps: [],
    checkpointDigest: 'a'.repeat(64),
    oracleDigest: 'b'.repeat(64),
    sonarReceipt: { status: 'OK', source: 'local-analyzer', projectKey: 'demo', conditions: [] },
    tasks: [
      {
        taskId: 't1',
        lane: 'sonar-remediation',
        title: 'Fix <script>alert(1)</script>',
        status: 'passed',
        prDraft: true,
        iterations: 2,
        durationMs: 1000,
        estimatedCostUsd: 0.14,
        summary: 'Fixed issue',
        testsPassed: true,
        qualityGate: 'OK',
        loopTrace: [],
        hookInterceptions: [],
        triage: [
          {
            key: 'k1',
            rule: 'typescript:S1523',
            component: 'src/a.ts',
            line: 2,
            verdict: 'FALSE_POSITIVE',
            evidence: '<b>comment only</b>',
          },
        ],
        regressionChecks: [{ round: 1, remaining: 0, newWarnings: 0, passed: true, source: 'local-analyzer' }],
      },
    ],
    hookInterceptions: [],
    crashRecoveryEvents: [],
    sonarBefore: { bugs: 1, vulnerabilities: 1, securityHotspots: 1, codeSmells: 1, coveragePercent: 64, qualityGate: 'ERROR' },
    sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 89, qualityGate: 'OK' },
    totalCostUsd: 0.14,
    budgetUsd: 2.0,
    estimatedDevHoursSaved: 1.4,
    killSwitchActive: false,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('tamper-evident morning briefing ledger', () => {
  it('builds deterministic hash chain, survives JSON roundtrip, and detects tampering', () => {
    const state = sampleState();
    const ledger = buildLedger(state);
    expect(ledger.entryCount).toBe(2);
    expect(verifyLedger(state, JSON.parse(JSON.stringify(ledger)))).toBe(true);

    // Tamper task field
    const tamperedState: ShiftState = {
      ...state,
      tasks: [{ ...state.tasks[0], qualityGate: 'ERROR' }],
    };
    expect(verifyLedger(tamperedState, ledger)).toBe(false);

    // Tamper genesis digest
    const tamperedDigest: ShiftState = { ...state, oracleDigest: 'c'.repeat(64) };
    expect(verifyLedger(tamperedDigest, ledger)).toBe(false);

    // Delete entry from ledger
    const deleted = { ...ledger, entries: [ledger.entries[0]] };
    expect(verifyLedger(state, deleted)).toBe(false);
  });

  it('binds zero-task shifts and escapes XSS in generated HTML briefing', () => {
    const emptyState: ShiftState = { ...sampleState(), tasks: [] };
    const emptyLedger = buildLedger(emptyState);
    expect(emptyLedger.entryCount).toBe(1);
    expect(verifyLedger(emptyState, emptyLedger)).toBe(true);

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-brief-'));
    tempDirs.push(outDir);
    const artifacts = generateMorningBriefing(sampleState(), outDir);
    const html = fs.readFileSync(artifacts.htmlPath, 'utf8');
    const json = JSON.parse(fs.readFileSync(artifacts.jsonPath, 'utf8')) as { ledger: ReturnType<typeof buildLedger> };
    const md = fs.readFileSync(artifacts.mdPath, 'utf8');

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<b>comment only</b>');
    expect(html).toContain('Tamper-Evident Evidence Ledger');
    expect(html).toContain('manual review');
    expect(md).toContain('Tamper-Evident Evidence Ledger');
    expect(verifyLedger(sampleState(), json.ledger)).toBe(true);
  });
});
