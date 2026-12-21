import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startDashboardServer } from '../src/dashboard/server.js';
import { isKillSwitchActive } from '../src/hooks/guardrails.js';
import type { FormalVerificationSummary, ShiftState } from '../src/types.js';
import { verifyAnTTProofReceipt } from '../src/workflows/orchestrator.js';

describe('Columbia Fleet Dashboard HTTP + SSE server', () => {
  it('serves dashboard HTML, JSON state with formalVerification, SSE stream, and toggles kill switch safely', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-dash-'));
    const ksPath = path.join(tempDir, 'KILL_SWITCH');
    const reportsDir = path.join(tempDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'morning-briefing.html'), '<html><body>Report OK</body></html>');

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir: path.join(tempDir, 'checkpoints'),
      reportsDir,
      killSwitchPath: ksPath,
    });

    try {
      const homeRes = await fetch(`${handle.url}/`);
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain('Autonomous 4-Lane Fleet Control Plane');
      expect(homeHtml).toContain('formal-proofs-badge');
      expect(homeHtml).toContain('Formal Verification &amp; AnTT Proofs');

      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as ShiftState;
      expect(stateJson.shiftId).toBe('idle-ready');
      expect(stateJson.killSwitchActive).toBe(false);
      expect(stateJson.formalVerification).toBeDefined();
      expect(stateJson.formalVerification?.modelCheckPassed).toBe(true);
      expect(stateJson.formalVerification?.statesExplored).toBeGreaterThan(0);
      expect(stateJson.formalVerification?.counterexamplesCount).toBe(0);
      expect(stateJson.formalVerification?.plantedBugsCaught).toBe(4);
      expect(stateJson.formalVerification?.plantedBugsTotal).toBe(4);

      const toggleRes = await fetch(`${handle.url}/api/kill-switch`, { method: 'POST' });
      expect(toggleRes.status).toBe(200);
      const toggleJson = (await toggleRes.json()) as { killSwitchActive: boolean };
      expect(toggleJson.killSwitchActive).toBe(true);
      expect(isKillSwitchActive(ksPath)).toBe(true);

      const reportRes = await fetch(`${handle.url}/report`);
      expect(reportRes.status).toBe(200);
      expect(await reportRes.text()).toContain('Report OK');

      const traversalRes = await fetch(`${handle.url}/../../package.json`);
      expect([403, 404]).toContain(traversalRes.status);
    } finally {
      await handle.close();
    }
  });

  it('serves persisted formalVerification summary verbatim on /api/state', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-dash-fv-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    fs.mkdirSync(checkpointDir, { recursive: true });
    const now = '2026-12-21T18:00:00.000Z';
    const expectedFv: FormalVerificationSummary = {
      checkedAt: now,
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
      anttReceiptHash: 'b'.repeat(64),
    };
    const persistedState: ShiftState = {
      shiftId: 'shift-persisted-fv',
      mode: 'demo',
      startedAt: now,
      updatedAt: now,
      status: 'completed',
      completedSteps: ['lane-sonar'],
      skippedOnResumeSteps: [],
      tasks: [],
      hookInterceptions: [],
      crashRecoveryEvents: [],
      sonarBefore: { bugs: 1, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 70, qualityGate: 'ERROR' },
      sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 90, qualityGate: 'OK' },
      totalCostUsd: 0.14,
      budgetUsd: 15,
      estimatedDevHoursSaved: 1.4,
      killSwitchActive: false,
      formalVerification: expectedFv,
    };
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), JSON.stringify(persistedState), 'utf8');

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir,
      killSwitchPath: path.join(tempDir, 'KILL_SWITCH'),
    });

    try {
      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as ShiftState;
      expect(stateJson.shiftId).toBe('shift-persisted-fv');
      expect(stateJson.formalVerification).toEqual(expectedFv);
    } finally {
      await handle.close();
    }
  });

  it('validates AnTT proof receipts strictly against theorems.antt SHA-256 and schema', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-receipt-'));
    const rattleDir = path.join(tempDir, 'verification', 'rattle');
    fs.mkdirSync(rattleDir, { recursive: true });

    // Missing receipt -> pending
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({ present: false, valid: false, status: 'pending' });

    const theoremsPath = path.join(rattleDir, 'theorems.antt');
    const receiptPath = path.join(rattleDir, 'proof-receipt.json');
    const theoremContent = '-- Night Shift AnTT fixture\npub thm1 : Unit\nthm1 = tt\n';
    fs.writeFileSync(theoremsPath, theoremContent, 'utf8');
    const hash = crypto.createHash('sha256').update(Buffer.from(theoremContent, 'utf8')).digest('hex');

    // Valid receipt with direct sha256 + string theorems
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check verification/rattle/theorems.antt',
        exitCode: 0,
        theoremsSha256: hash,
        theorems: ['thm1', 'thm2', 'thm3', 'thm4', 'thm5', 'thm6'],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
      present: true,
      valid: true,
      status: 'verified',
      theoremsProved: 6,
      receiptHash: hash,
    });

    // Valid receipt with nested artifact.sha256 + object theorems
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        cmd: 'antt check theorems.antt',
        exit_code: 0,
        artifact: { sha256: hash.toUpperCase() },
        provedTheorems: [{ name: 'kill_switch_dominance' }, { name: 'branch_authority' }],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
      present: true,
      valid: true,
      status: 'verified',
      theoremsProved: 2,
      receiptHash: hash,
    });

    // Tampered SHA-256 -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check theorems.antt',
        exitCode: 0,
        theoremsSha256: '0'.repeat(64),
        theorems: ['thm1'],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({ present: true, valid: false, status: 'pending' });

    // Non-zero exitCode -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 1, sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Missing command -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ exitCode: 0, sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Invalid hash format -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, sha256: 'not-a-hash', theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Empty theorems -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, sha256: hash, theorems: [] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Malformed JSON and non-object JSON -> invalid
    fs.writeFileSync(receiptPath, '[]', 'utf8');
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);
    fs.writeFileSync(receiptPath, '{broken', 'utf8');
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Missing theorems.antt -> invalid
    fs.rmSync(theoremsPath);
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);
  });
});
