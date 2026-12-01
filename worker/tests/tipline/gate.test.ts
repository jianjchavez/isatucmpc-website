import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../../src/index';

const ORIGIN = 'https://isatucmpc.coop';
const API = 'https://forms.isatucmpc.coop/api/tipline';
const PATHS = ['/_ping', '/report', '/cases', '/anything/at/all'];

const call = (path: string, method: string, over: Partial<typeof env> = {}) =>
  worker.fetch(
    new Request(`${API}${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined }),
    { ...env, ...over },
  );

describe('tipline gate', () => {
  it('answers when TIPLINE_ENABLED is on and both bindings are present', async () => {
    const res = await call('/_ping', 'GET');
    expect(res.status).toBe(200);
  });

  it('every /api/tipline route returns 404 when TIPLINE_ENABLED is off', async () => {
    for (const value of ['off', '', 'ON', undefined]) {
      for (const path of PATHS) {
        for (const method of ['GET', 'POST']) {
          const res = await call(path, method, { TIPLINE_ENABLED: value });
          expect(res.status, `${method} ${path} with ${value}`).toBe(404);
          expect(await res.json()).toEqual({ error: 'not-found' });
        }
      }
    }
  });

  it('returns 404 when TIP_DB binding is absent', async () => {
    for (const path of PATHS) {
      const res = await call(path, 'GET', { TIP_DB: undefined });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not-found' });
    }
  });

  it('returns 404 when TIP_FILES binding is absent', async () => {
    const res = await call('/_ping', 'GET', { TIP_FILES: undefined });
    expect(res.status).toBe(404);
  });

  it('rejects a POST from a foreign origin when on', async () => {
    const res = await worker.fetch(
      new Request(`${API}/_ping`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }),
      env,
    );
    expect(res.status).toBe(403);
  });
});
