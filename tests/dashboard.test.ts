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
      budgetUsd: 25,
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
      expect(stateJson.budgetUsd).toBe(25);
      expect(stateJson.formalVerification).toBeDefined();
      expect(stateJson.formalVerification?.modelCheckPassed).toBe(true);
      expect(stateJson.formalVerification?.statesExplored).toBeGreaterThan(0);
      expect(stateJson.formalVerification?.counterexamplesCount).toBe(0);
      expect(stateJson.formalVerification?.plantedBugsCaught).toBe(4);
      expect(stateJson.formalVerification?.plantedBugsTotal).toBe(4);

      const proofsRes = await fetch(`${handle.url}/api/proofs`);
      expect(proofsRes.status).toBe(200);
      const proofsJson = (await proofsRes.json()) as FormalVerificationSummary;
      expect(proofsJson.modelCheckPassed).toBe(true);
      expect(proofsJson.statesExplored).toBeGreaterThanOrEqual(15_000);
      expect(proofsJson.plantedBugsCaught).toBe(4);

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

      expect(homeHtml).toContain('Morning Report Delivery');
      const deliveryStatusRes = await fetch(`${handle.url}/api/delivery`);
      expect(deliveryStatusRes.status).toBe(200);
      const deliveryStatusJson = (await deliveryStatusRes.json()) as {
        channels: Array<{ channel: string }>;
        latestReceipt: unknown;
      };
      expect(deliveryStatusJson.channels.map((c) => c.channel)).toEqual(['slack', 'discord', 'email']);

      const deliverDryRes = await fetch(`${handle.url}/api/deliver`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(deliverDryRes.status).toBe(200);
      const deliverDryJson = (await deliverDryRes.json()) as {
        receipt: { dryRun: boolean; allSucceeded: boolean; results: Array<{ status: string }> };
      };
      expect(deliverDryJson.receipt.dryRun).toBe(true);
      expect(deliverDryJson.receipt.allSucceeded).toBe(true);
      expect(deliverDryJson.receipt.results.every((r) => r.status === 'dry_run')).toBe(true);
      expect(fs.existsSync(path.join(reportsDir, 'delivery-receipts.json'))).toBe(true);

      const deliverBadRes = await fetch(`${handle.url}/api/deliver`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channels: ['sms'] }),
      });
      expect(deliverBadRes.status).toBe(400);
    } finally {
      await handle.close();
    }
  });

  it('serves persisted formalVerification summary verbatim on /api/state', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-dash-fv-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    fs.mkdirSync(checkpointDir, { recursive: true });
    // Corrupt latest-state.json falls back cleanly to idle state instead of crashing
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), '{corrupt', 'utf8');

    const fallbackHandle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir,
      budgetUsd: 12,
      killSwitchPath: path.join(tempDir, 'KILL_SWITCH'),
    });
    try {
      const fallbackRes = await fetch(`${fallbackHandle.url}/api/state`);
      expect(fallbackRes.status).toBe(200);
      const fallbackJson = (await fallbackRes.json()) as ShiftState;
      expect(fallbackJson.shiftId).toBe('idle-ready');
      expect(fallbackJson.budgetUsd).toBe(12);
    } finally {
      await fallbackHandle.close();
    }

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

    // Valid receipt with direct sha256 + string theorems + soundness fields
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check verification/rattle/theorems.antt',
        exitCode: 0,
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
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
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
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

    // Reject receipts failing soundness checks: verdict, trustClean, holes, axioms
    for (const badPatch of [
      { verdict: 'rejected' },
      { trustClean: false },
      { holes: 1 },
      { axioms: ['postulate'] },
    ]) {
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({
          command: 'antt check theorems.antt',
          exitCode: 0,
          verdict: 'accepted',
          trustClean: true,
          holes: 0,
          axioms: [],
          theoremsSha256: hash,
          theorems: ['thm1'],
          ...badPatch,
        }),
        'utf8',
      );
      expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
        present: true,
        valid: false,
        status: 'pending',
      });
    }

    // Tampered SHA-256 -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check theorems.antt',
        exitCode: 0,
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
        theoremsSha256: '0'.repeat(64),
        theorems: ['thm1'],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({ present: true, valid: false, status: 'pending' });

    // Non-zero exitCode -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 1, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Missing command -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Invalid hash format -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: 'not-a-hash', theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Empty theorems -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: [] }),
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
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);
  });
});
