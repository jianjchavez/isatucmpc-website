import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const PATHS = ['', '/_ping', '/report', '/cases', '/anything/at/all'];
const METHODS = ['GET', 'POST', 'OPTIONS'];

const call = (path: string, method: string, over: Partial<typeof env> = {}) => {
  const headers: Record<string, string> = { origin: ORIGIN, 'content-type': 'application/json' };
  if (method === 'OPTIONS') headers['access-control-request-method'] = 'POST';
  return worker.fetch(
    new Request(`${API}${path}`, { method, headers, body: method === 'POST' || method === 'PUT' ? '{}' : undefined }),
    { ...env, ...over },
  );
};

describe('tipline gate', () => {
  it('answers when TIPLINE_ENABLED is on and both bindings are present', async () => {
    const res = await call('/_ping', 'GET');
    expect(res.status).toBe(200);
  });

  it('every /api/tipline route returns 404 when TIPLINE_ENABLED is off', async () => {
    for (const value of ['off', '', 'ON', undefined]) {
      for (const path of PATHS) {
        for (const method of METHODS) {
          const res = await call(path, method, { TIPLINE_ENABLED: value });
          expect(res.status, `${method} ${path} with ${value}`).toBe(404);
          expect(await res.json()).toEqual({ error: 'not-found' });
        }
      }
    }
  });

  it('returns 404 when TIP_DB binding is absent', async () => {
    for (const path of PATHS) {
      for (const method of METHODS) {
        const res = await call(path, method, { TIP_DB: undefined });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(await res.json()).toEqual({ error: 'not-found' });
      }
    }
  });

  it('returns 404 when TIP_FILES binding is absent', async () => {
    for (const method of METHODS) {
      const res = await call('/_ping', method, { TIP_FILES: undefined });
      expect(res.status, method).toBe(404);
      expect(await res.json()).toEqual({ error: 'not-found' });
    }
  });

  it('rejects a POST from a foreign origin when on', async () => {
    const res = await worker.fetch(
      new Request(`${API}/_ping`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }),
      env,
    );
    expect(res.status).toBe(403);
  });

  it('rejects every non-GET method from a foreign origin when on', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await worker.fetch(
        new Request(`${API}/_ping`, { method, headers: { origin: 'https://evil.example' }, body: method === 'DELETE' ? undefined : '{}' }),
        env,
      );
      expect(res.status, method).toBe(403);
    }
  });

  it('preflight allows the upload headers and methods for the site origin when on', async () => {
    const res = await worker.fetch(
      new Request(`${API}/_ping`, {
        method: 'OPTIONS',
        headers: { origin: ORIGIN, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-upload-token, x-iv' },
      }),
      env,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) expect(res.headers.get('access-control-allow-methods')).toContain(m);
    for (const h of ['content-type', 'authorization', 'x-upload-token', 'x-iv']) expect(res.headers.get('access-control-allow-headers')).toContain(h);
  });
});
