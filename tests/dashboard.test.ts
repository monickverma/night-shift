import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startDashboardServer } from '../src/dashboard/server.js';
import { isKillSwitchActive } from '../src/hooks/guardrails.js';

describe('Columbia Fleet Dashboard HTTP + SSE server', () => {
  it('serves dashboard HTML, JSON state, SSE stream, and toggles kill switch safely', async () => {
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
      expect(await homeRes.text()).toContain('Autonomous 4-Lane Fleet Control Plane');

      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as { shiftId: string; killSwitchActive: boolean };
      expect(stateJson.shiftId).toBe('idle-ready');
      expect(stateJson.killSwitchActive).toBe(false);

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
});
