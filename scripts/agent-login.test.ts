// @vitest-environment node
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgentLogin, SupervisedLoopback } from './agent-login.js';

const env = {
  ENTRA_TENANT_ID: 'f3fd9065-a1e6-491e-959a-c53386be12df',
  ENTRA_CLIENT_ID: '4806532f-24c4-4f98-8e13-ae36f08bdb73',
  ENTRA_CLI_CLIENT_ID: '1e93a6ac-252c-4d4f-a367-dc737cb8980a',
};
const listeners: SupervisedLoopback[] = [];
afterEach(() => {
  for (const listener of listeners.splice(0)) listener.closeServer();
});

async function callback(listener: SupervisedLoopback, path: string, host?: string) {
  let uri: string | undefined;
  for (let i = 0; i < 50 && !uri; i++) {
    try { uri = listener.getRedirectUri(); } catch { await new Promise((resolve) => setTimeout(resolve, 2)); }
  }
  if (!uri) throw new Error('Test listener did not become ready.');
  const url = new URL(uri);
  return new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: url.port, path, headers: { host: host ?? url.host },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode!, body, location: res.headers.location }));
    });
    req.once('error', reject);
    req.end();
  });
}

describe('supervised delegated agent login helper', () => {
  it('uses the separate public client scope and passes the token only in child environment', async () => {
    const run = vi.fn(async () => 7);
    const stdout = vi.spyOn(console, 'log');
    const result = await runAgentLogin(['--', 'agent-command', '--safe'], env, {
      acquire: async (request) => {
        expect(request.scopes).toEqual([`api://${env.ENTRA_CLIENT_ID}/access_as_user`]);
        expect(request.prompt).toBe('select_account');
        expect(request.loopbackClient).toBeInstanceOf(SupervisedLoopback);
        return {
          accessToken: 'synthetic-access-token',
          idTokenClaims: { nonce: request.nonce },
          tenantId: env.ENTRA_TENANT_ID,
        };
      },
      run,
    });
    expect(result).toBe(7);
    expect(run).toHaveBeenCalledWith('agent-command', ['--safe'], {
      ...env, SUNSET_CHESS_ACCESS_TOKEN: 'synthetic-access-token',
    });
    expect(stdout).not.toHaveBeenCalled();
    stdout.mockRestore();
    expect(env).not.toHaveProperty('SUNSET_CHESS_ACCESS_TOKEN');
  });

  it('requires explicit tenant/API/CLI configuration and an explicit child command', async () => {
    await expect(runAgentLogin([], env)).rejects.toThrow('Usage');
    await expect(runAgentLogin(['--', 'agent'], {})).rejects.toThrow('ENTRA_CLI_CLIENT_ID');
  });

  it.each(['nonce', 'tenant', 'missing-token'])('does not execute a child for a bad %s', async (failure) => {
    const run = vi.fn(async () => 0);
    await expect(runAgentLogin(['--', 'agent'], env, {
      acquire: async (request) => ({
        accessToken: failure === 'missing-token' ? '' : 'synthetic-access-token',
        idTokenClaims: { nonce: failure === 'nonce' ? 'wrong' : request.nonce },
        tenantId: failure === 'tenant' ? 'another-tenant' : env.ENTRA_TENANT_ID,
      }),
      run,
    })).rejects.toThrow('Unexpected Microsoft');
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects wrong/duplicate state and hostile Host before accepting the matching callback', async () => {
    const listener = new SupervisedLoopback('synthetic-state');
    listeners.push(listener);
    const received = listener.listenForAuthCode();
    expect((await callback(listener, '/?code=not-accepted&state=wrong')).status).toBe(400);
    expect((await callback(listener, '/?code=not-accepted&state=synthetic-state&state=synthetic-state')).status).toBe(400);
    expect((await callback(listener, '/?code=not-accepted&state=synthetic-state', 'evil.example')).status).toBe(400);
    const accepted = await callback(listener, '/?code=synthetic-code&state=synthetic-state');
    expect(accepted.status).toBe(303);
    expect(accepted.location).toBe('/complete');
    expect(accepted.body).not.toContain('synthetic-code');
    expect(await received).toEqual({ code: 'synthetic-code', state: 'synthetic-state' });
  });

  it('times out rather than leaving an unbounded pending login', async () => {
    const listener = new SupervisedLoopback('synthetic-state', 15);
    listeners.push(listener);
    await expect(listener.listenForAuthCode()).rejects.toThrow('timed out');
    expect(() => listener.getRedirectUri()).toThrow('not ready');
  });

  it('rejects a malformed raw HTTP target without aborting the pending sign-in', async () => {
    const listener = new SupervisedLoopback('synthetic-state');
    listeners.push(listener);
    const received = listener.listenForAuthCode();
    const malformed = await callback(listener, '//[');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toBe('Invalid sign-in callback.');
    const accepted = await callback(listener, '/?code=synthetic-code&state=synthetic-state');
    expect(accepted.status).toBe(303);
    expect(await received).toEqual({ code: 'synthetic-code', state: 'synthetic-state' });
  });
});
