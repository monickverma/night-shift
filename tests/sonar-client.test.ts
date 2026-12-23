import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SonarClient,
  scanLocalSonarIssues,
  summarizeSonarMetrics,
} from '../src/sonar/client.js';

describe('sonar client and local analyzer', () => {
  it('detects intentional Sonar vulnerabilities and hotspots in demo-target', () => {
    const issues = scanLocalSonarIssues(path.resolve('demo-target'));
    const rules = issues.map((i) => i.rule);
    expect(rules).toContain('typescript:S4790');
    expect(rules).toContain('typescript:S1523');
    expect(rules).toContain('typescript:S1440');

    const snapshot = summarizeSonarMetrics(issues, 64);
    expect(snapshot.vulnerabilities).toBeGreaterThanOrEqual(1);
    expect(snapshot.securityHotspots).toBeGreaterThanOrEqual(1);
    expect(snapshot.qualityGate).toBe('ERROR');
  });

  it('evaluates clean metrics as Quality Gate OK and handles local fallback without token', async () => {
    const client = new SonarClient({ token: '' });
    expect(client.hasLiveCredentials()).toBe(false);
    const localIssues = await client.fetchIssues(path.resolve('demo-target'));
    expect(localIssues.length).toBeGreaterThanOrEqual(3);

    const gate = await client.fetchQualityGate(path.resolve('demo-target'), 64);
    expect(gate.source).toBe('local-analyzer');
    expect(gate.status).toBe('ERROR');

    const clean = summarizeSonarMetrics([], 88);
    expect(clean.qualityGate).toBe('OK');
  });

  it('calls SonarQube Cloud REST API when token is configured', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          issues: [
            {
              key: 'AX1',
              rule: 'typescript:S4790',
              severity: 'CRITICAL',
              type: 'VULNERABILITY',
              component: 'src/auth.ts',
              line: 5,
              message: 'Weak MD5 hash',
            },
          ],
        }),
        { status: 200 },
      ),
    ).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          projectStatus: { status: 'OK', conditions: [{ metricKey: 'coverage', status: 'OK', actualValue: '88' }] },
        }),
        { status: 200 },
      ),
    );

    try {
      const client = new SonarClient({ token: 'fake-test-token', projectKey: 'monickverma_night-shift' });
      const issues = await client.fetchIssues();
      expect(issues).toHaveLength(1);
      expect(issues[0].rule).toBe('typescript:S4790');

      const gate = await client.fetchQualityGate();
      expect(gate.source).toBe('sonarcloud-api');
      expect(gate.status).toBe('OK');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('paginates SonarQube Cloud issues, handles HTTP/timeout errors, and clamps invalid coverage', async () => {
    // NaN coverage must fail closed (0 -> ERROR), and security hotspot must trigger ERROR
    const nanMetrics = summarizeSonarMetrics([], Number.NaN);
    expect(nanMetrics.coveragePercent).toBe(0);
    expect(nanMetrics.qualityGate).toBe('ERROR');

    const hotspotMetrics = summarizeSonarMetrics(
      [
        {
          key: 'HS1',
          rule: 'typescript:S1523',
          severity: 'MAJOR',
          type: 'SECURITY_HOTSPOT',
          component: 'src/a.ts',
          line: 1,
          message: 'Hotspot',
        },
      ],
      95,
    );
    expect(hotspotMetrics.qualityGate).toBe('ERROR');

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            paging: { pageIndex: 1, pageSize: 1, total: 2 },
            issues: [
              {
                key: 'P1',
                rule: 'typescript:S1440',
                severity: 'MAJOR',
                type: 'CODE_SMELL',
                component: 'src/a.ts',
                line: 2,
                message: 'Page 1',
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            paging: { pageIndex: 2, pageSize: 1, total: 2 },
            issues: [
              {
                key: 'P2',
                rule: 'typescript:S4790',
                severity: 'CRITICAL',
                type: 'VULNERABILITY',
                component: 'src/b.ts',
                line: 9,
                message: 'Page 2',
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('server error', { status: 503 }))
      .mockResolvedValueOnce(new Response('server error', { status: 503 }))
      .mockResolvedValueOnce(new Response('server error', { status: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));

    try {
      const client = new SonarClient({ token: 'fake-token', timeoutMs: 250 });
      const paged = await client.fetchIssues();
      expect(paged.map((i) => i.key)).toEqual(['P1', 'P2']);

      await expect(client.fetchQualityGate()).rejects.toThrow(/HTTP 503/);
      await expect(client.fetchQualityGate()).rejects.toThrow(/timed out after 250ms/);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('retries transient network errors and recovers cleanly', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            projectStatus: { status: 'OK', conditions: [] },
          }),
          { status: 200 },
        ),
      );

    try {
      const client = new SonarClient({ projectKey: 'monickverma_night-shift', publicProject: true, timeoutMs: 250 });
      const gate = await client.fetchQualityGate();
      expect(gate.status).toBe('OK');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
