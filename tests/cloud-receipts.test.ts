import { describe, expect, it, vi } from 'vitest';
import { SonarClient } from '../src/sonar/client.js';

describe('public SonarQube Cloud receipts', () => {
  it('omits Authorization and organization headers for publicProject anonymous requests', async () => {
    const capturedUrls: string[] = [];
    const capturedAuths: Array<string | null> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof URL ? input.toString() : String(input);
      capturedUrls.push(url);
      const headers = new Headers(init?.headers);
      capturedAuths.push(headers.get('Authorization'));
      if (url.includes('/api/issues/search')) {
        return new Response(JSON.stringify({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }), { status: 200 });
      }
      if (url.includes('/api/measures/component')) {
        return new Response(
          JSON.stringify({
            component: {
              measures: [
                { metric: 'coverage', value: '82.8' },
                { metric: 'bugs', value: '0' },
                { metric: 'vulnerabilities', value: '0' },
                { metric: 'security_hotspots', value: '0' },
                { metric: 'code_smells', value: '0' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ projectStatus: { status: 'OK', conditions: [] } }),
        { status: 200 },
      );
    });

    try {
      const client = new SonarClient({
        token: '',
        publicProject: true,
        projectKey: 'monickverma_night-shift',
        organization: 'monickverma',
      });
      expect(client.hasCloudAccess()).toBe(true);
      expect(client.hasLiveCredentials()).toBe(false);

      const issues = await client.fetchIssues();
      expect(issues).toEqual([]);
      const gate = await client.fetchQualityGate();
      expect(gate.source).toBe('sonarcloud-api');
      expect(gate.status).toBe('OK');
      const metrics = await client.fetchMetrics(gate.status);
      expect(metrics.coveragePercent).toBe(82.8);
      expect(metrics.qualityGate).toBe('OK');

      expect(capturedUrls[0]).not.toContain('organization=');
      expect(capturedAuths.every((a) => a === null)).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps default SonarClient without token or publicProject strictly offline', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    try {
      const client = new SonarClient({ token: '' });
      expect(client.hasCloudAccess()).toBe(false);
      const gate = await client.fetchQualityGate(undefined, 85);
      expect(gate.source).toBe('local-analyzer');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
