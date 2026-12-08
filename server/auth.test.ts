// @vitest-environment node
import { randomBytes, createHash } from 'node:crypto';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EncryptJWT, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import {
  createEntraAuthentication,
  readEntraAuthConfig,
  type EntraAuthConfig,
  type EntraAuthDependencies,
} from './auth.js';
import { allowedHostAuthority, allowedOriginValue, createSunsetServer } from './httpServer.js';
import type { ChessRepository } from './repository.js';
import type { Database } from './database.js';

const tenantId = 'f3fd9065-a1e6-491e-959a-c53386be12df';
const clientId = '4806532f-24c4-4f98-8e13-ae36f08bdb73';
const userId = '3511471e-4007-427b-a630-d17c422c29fe';
const otherId = '11111111-2222-4333-8444-555555555555';
const origin = 'https://chess.example.test';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const initialTime = Date.UTC(2026, 11, 7, 18);
const config: EntraAuthConfig = {
  tenantId, clientId, publicOrigin: origin,
  clientSecret: 'synthetic-test-secret-not-a-credential',
  sessionSecret: randomBytes(32).toString('base64url'),
  allowedUserIds: [userId],
};
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
const servers: Server[] = [];

beforeAll(async () => { keys = await generateKeyPair('RS256'); });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
});

async function token(
  claims: JWTPayload = {},
  options: { audience?: string; issuer?: string; expires?: number; privateKey?: CryptoKey } = {},
) {
  return new SignJWT({
    sub: 'synthetic-subject', tid: tenantId, oid: userId, ver: '2.0', ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(options.issuer ?? issuer)
    .setAudience(options.audience ?? clientId)
    .setIssuedAt(initialTime / 1000)
    .setExpirationTime(options.expires ?? initialTime / 1000 + 3600)
    .sign(options.privateKey ?? keys.privateKey);
}

async function fixture(overrides: Partial<EntraAuthConfig> = {}) {
  let time = initialTime;
  let authorization: Parameters<NonNullable<EntraAuthDependencies['oidc']>['authorizationUrl']>[0];
  let nonceOverride: string | undefined;
  let idClaims: JWTPayload = {};
  const redeem = vi.fn<NonNullable<EntraAuthDependencies['oidc']>['redeem']>(async () => ({
    idToken: await token({ nonce: nonceOverride ?? authorization.nonce, ...idClaims }),
  }));
  const auth = createEntraAuthentication({ ...config, ...overrides }, {
    now: () => time,
    signingKey: async () => keys.publicKey,
    oidc: {
      authorizationUrl: async (value) => {
        authorization = value;
        const url = new URL(`${issuer}/authorize`);
        url.searchParams.set('state', value.state!);
        url.searchParams.set('nonce', value.nonce!);
        return url.href;
      },
      redeem,
    },
  });
  const listSessions = vi.fn(async () => [{ id: 1, name: 'Synthetic club session' }]);
  const createSession = vi.fn(async () => ({ id: 2 }));
  const query = vi.fn(async () => ({ rows: [] }));
  const server = createSunsetServer({
    listClubSessions: listSessions, createClubSession: createSession,
  } as unknown as ChessRepository, { query } as unknown as Database, undefined, { auth });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, options: {
    method?: string; headers?: Record<string, string>; body?: string;
  } = {}) => new Promise<{
    status: number; headers: import('node:http').IncomingHttpHeaders; body: string;
  }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method: options.method ?? 'GET',
      headers: { host: new URL(auth.publicOrigin).host, ...options.headers },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
  const login = async () => {
    const start = await call('/auth/login?returnTo=https://evil.example');
    expect(start.status).toBe(302);
    const pending = start.headers['set-cookie']![0].split(';')[0];
    return {
      pending,
      state: new URL(start.headers.location!).searchParams.get('state')!,
    };
  };
  const session = async () => {
    const { pending, state } = await login();
    const callback = await call(`/auth/callback?code=synthetic-code&state=${state}`, {
      headers: { cookie: pending },
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe('/');
    return callback.headers['set-cookie']!.find((value) =>
      value.startsWith(`${auth.publicOrigin.startsWith('https:') ? '__Host-' : ''}sunset-session=`))!
      .split(';')[0];
  };
  return {
    call, login, session, redeem, listSessions, createSession, query,
    authorization: () => authorization,
    advance: (milliseconds: number) => { time += milliseconds; },
    nonce: (value: string) => { nonceOverride = value; },
    idClaims: (value: JWTPayload) => { idClaims = value; },
  };
}

describe('Entra configuration and HTTP security boundary', () => {
  it('fails closed without configuration and rejects insecure/public or malformed settings', () => {
    expect(() => readEntraAuthConfig({ NODE_ENV: 'production' })).toThrow('SUNSET_CHESS_PUBLIC_ORIGIN');
    for (const patch of [
      { publicOrigin: 'http://public.example' },
      { publicOrigin: 'https://user:password@chess.example.test' },
      { publicOrigin: `${origin}/path` },
      { allowedUserIds: [] }, { allowedUserIds: ['*'] },
      { sessionSecret: 'short' }, { tenantId: 'common' },
    ]) expect(() => createEntraAuthentication({ ...config, ...patch })).toThrow();
    expect(readEntraAuthConfig({
      SUNSET_CHESS_PUBLIC_ORIGIN: origin, ENTRA_TENANT_ID: tenantId, ENTRA_CLIENT_ID: clientId,
      ENTRA_CLIENT_SECRET: config.clientSecret, SUNSET_CHESS_SESSION_SECRET: config.sessionSecret,
      ENTRA_ALLOWED_USER_IDS: userId,
    })).toEqual(config);
  });

  it('retains the original loopback-only helper signatures and behaviour', () => {
    expect(allowedHostAuthority('localhost:4180')).toBe(true);
    expect(allowedHostAuthority('127.0.0.1:1234')).toBe(true);
    expect(allowedHostAuthority('chess.example.test')).toBe(false);
    expect(allowedHostAuthority('localhost:4180@evil.example')).toBe(false);
    expect(allowedOriginValue(undefined)).toBe(true);
    expect(allowedOriginValue('http://localhost:4180')).toBe(true);
    expect(allowedOriginValue('https://chess.example.test')).toBe(false);
  });

  it('permits only the configured authority/origin, with unauthenticated loopback health probes', async () => {
    const f = await fixture();
    expect((await f.call('/health', { headers: { host: 'localhost:9999' } })).status).toBe(200);
    expect((await f.call('/api/sessions', { headers: { host: 'localhost:9999' } })).status).toBe(403);
    expect((await f.call('/health', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await f.call('/api/sessions', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await f.call('/health', { headers: { host: 'evil.example', 'x-forwarded-host': 'chess.example.test' } })).status).toBe(403);
  });

  it('protects data APIs, contract, static UI and MCP without trusting X-MS-* headers', async () => {
    const f = await fixture();
    for (const path of ['/api/sessions', '/api/contract', '/.well-known/sunset-chess-contract', '/mcp', '/assets/app.js']) {
      const response = await f.call(path, {
        method: path === '/mcp' ? 'POST' : 'GET',
        headers: {
          'x-ms-client-principal-id': userId,
          'x-ms-client-principal': Buffer.from(JSON.stringify({ userId })).toString('base64'),
        },
      });
      expect(response.status, path).toBe(401);
      expect(JSON.parse(response.body).code).toBe('authentication_required');
    }
    const navigation = await f.call('/', { headers: { accept: 'text/html' } });
    expect(navigation.status).toBe(302);
    expect(navigation.headers.location).toBe('/auth/login');
    expect(f.listSessions).not.toHaveBeenCalled();
  });
});

describe('MSAL authorization-code transaction and browser session', () => {
  it('uses cookie-bound state/nonce and S256 PKCE, creates an encrypted finite Secure session', async () => {
    const f = await fixture();
    const { pending, state } = await f.login();
    const args = f.authorization();
    expect(args).toMatchObject({
      redirectUri: `${origin}/auth/callback`, scopes: ['openid', 'profile'],
      codeChallengeMethod: 'S256', responseMode: 'query',
    });
    expect(pending).not.toContain(state);
    const callback = await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
      headers: { cookie: pending },
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe('/');
    const verifier = f.redeem.mock.calls[0]?.[0];
    // MSAL receives the verifier from the authenticated browser transaction cookie.
    expect(verifier).toBeDefined();
    const request = verifier as unknown as { codeVerifier: string };
    expect(createHash('sha256').update(request.codeVerifier).digest('base64url')).toBe(args.codeChallenge);
    const sessionCookie = callback.headers['set-cookie']![1];
    expect(sessionCookie).toContain('; HttpOnly; SameSite=Lax; Max-Age=3600; Secure');
    expect(sessionCookie).not.toContain(userId);
    const session = sessionCookie.split(';')[0];
    const allowed = await f.call('/api/sessions', { headers: { cookie: session } });
    expect(allowed.status).toBe(200);
    expect(f.listSessions).toHaveBeenCalledOnce();
    const info = await f.call('/auth/session', { headers: { cookie: session } });
    expect(JSON.parse(info.body)).toEqual({
      authenticated: true, userId, expiresAt: initialTime + 3600_000,
    });
    expect(info.headers['cache-control']).toBe('no-store');
    expect(info.body).not.toContain('synthetic-code');
  });

  it.each(['missing-cookie', 'wrong-state', 'duplicate-state', 'expired-state', 'tampered-cookie', 'provider-error'])(
    'rejects %s without redeeming a code', async (failure) => {
      const f = await fixture();
      const { pending, state } = await f.login();
      if (failure === 'expired-state') f.advance(601_000);
      let path = `/auth/callback?code=synthetic-code&state=${failure === 'wrong-state' ? 'wrong' : state}`;
      if (failure === 'duplicate-state') path += `&state=${state}`;
      if (failure === 'provider-error') path += '&error=access_denied&error_description=SECRET';
      const response = await f.call(path, {
        headers: failure === 'missing-cookie' ? {} : {
          cookie: failure === 'tampered-cookie' ? `${pending}broken` : pending,
        },
      });
      expect(response.status).toBe(401);
      expect(f.redeem).not.toHaveBeenCalled();
      expect(response.headers['set-cookie']).toEqual([
        expect.stringMatching(/^__Host-sunset-login=;.*Max-Age=0/),
      ]);
      expect(response.body).not.toContain('SECRET');
    },
  );

  it.each(['missing-login', 'wrong-state', 'failed-redemption'])(
    'preserves an authenticated browser session after a cross-site callback with %s', async (failure) => {
      const f = await fixture();
      const session = await f.session();
      const { pending, state } = await f.login();
      const browser = new Map([session, pending].map((value) => {
        const [name, content] = value.split('=');
        return [name, content] as const;
      }));
      if (failure === 'missing-login') browser.delete('__Host-sunset-login');
      if (failure === 'failed-redemption') f.redeem.mockRejectedValueOnce(new Error('Synthetic provider failure'));
      const cookieHeader = () => [...browser].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await f.call(`/auth/callback?code=invalid&state=${failure === 'wrong-state' ? 'invalid' : state}`, {
        headers: { cookie: cookieHeader(), 'sec-fetch-site': 'cross-site' },
      });
      expect(response.status).toBe(401);
      // Apply the response cookies as a browser would before the next request.
      for (const header of response.headers['set-cookie'] ?? []) {
        const [name, value] = header.split(';')[0].split('=');
        if (header.includes('Max-Age=0')) browser.delete(name);
        else browser.set(name, value);
      }
      expect(browser.has('__Host-sunset-login')).toBe(false);
      const sessionInfo = await f.call('/auth/session', { headers: { cookie: cookieHeader() } });
      expect(sessionInfo.status).toBe(200);
      expect(JSON.parse(sessionInfo.body)).toMatchObject({ authenticated: true, userId });
      expect((await f.call('/api/sessions', { headers: { cookie: cookieHeader() } })).status).toBe(200);
    },
  );

  it.each(['wrong-nonce', 'wrong-tenant', 'unapproved-user'])('rejects callback %s', async (failure) => {
    const f = await fixture();
    if (failure === 'wrong-nonce') f.nonce('not-the-transaction-nonce');
    if (failure === 'wrong-tenant') f.idClaims({ tid: otherId });
    if (failure === 'unapproved-user') f.idClaims({ oid: otherId });
    const { pending, state } = await f.login();
    expect((await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
      headers: { cookie: pending },
    })).status).toBe(401);
  });

  it('rejects forged, expired, wrong-purpose and duplicate cookies', async () => {
    const f = await fixture();
    const session = await f.session();
    expect((await f.call('/api/sessions', {
      headers: { cookie: `${session}broken` },
    })).status).toBe(401);
    expect((await f.call('/api/sessions', {
      headers: { cookie: `${session}; ${session}` },
    })).status).toBe(401);
    const { pending } = await f.login();
    expect((await f.call('/api/sessions', {
      headers: { cookie: pending.replace('__Host-sunset-login=', '__Host-sunset-session=') },
    })).status).toBe(401);
    f.advance(3601_000);
    expect((await f.call('/api/sessions', { headers: { cookie: session } })).status).toBe(401);
  });

  it('rechecks the user allowlist for decrypted sessions', async () => {
    const f = await fixture();
    const encrypted = await new EncryptJWT({ oid: otherId, tid: tenantId })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuer(origin).setAudience('sunset-chess:session')
      .setIssuedAt(initialTime / 1000).setExpirationTime(initialTime / 1000 + 3600)
      .encrypt(Buffer.from(config.sessionSecret, 'base64url'));
    expect((await f.call('/api/sessions', {
      headers: { cookie: `__Host-sunset-session=${encrypted}` },
    })).status).toBe(401);
  });

  it('requires exact same-origin evidence for cookie-authenticated mutations and logout', async () => {
    const f = await fixture();
    const session = await f.session();
    const invalidHeaders: Record<string, string>[] = [
      {}, { origin: 'https://evil.example' },
      { origin, 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of invalidHeaders) {
      expect((await f.call('/api/sessions', {
        method: 'POST', headers: { cookie: session, ...headers },
      })).status).toBe(403);
    }
    expect(f.createSession).not.toHaveBeenCalled();
    expect((await f.call('/api/sessions', {
      method: 'POST', headers: { cookie: session, origin, 'sec-fetch-site': 'same-origin' },
    })).status).toBe(201);
    expect((await f.call('/auth/logout', { method: 'POST', headers: { cookie: session } })).status).toBe(403);
    expect((await f.call('/auth/logout', { headers: { cookie: session } })).status).toBe(405);
    const logout = await f.call('/auth/logout', {
      method: 'POST', headers: { cookie: session, origin },
    });
    expect(logout.status).toBe(303);
    expect(logout.headers['set-cookie']!.every((value) => value.includes('Max-Age=0'))).toBe(true);
    expect(logout.headers.location).toBe('/auth/signed-out');
    expect((await f.call('/auth/signed-out')).status).toBe(200);
  });

  it('supports identical OIDC/session behavior on explicitly configured localhost', async () => {
    const f = await fixture({ publicOrigin: 'http://localhost:4180' });
    const session = await f.session();
    expect(session).toMatch(/^sunset-session=/);
    expect(f.authorization().redirectUri).toBe('http://localhost:4180/auth/callback');
    expect((await f.call('/api/sessions', { headers: { cookie: session } })).status).toBe(200);
  });

  it('bounds authentication starts without keeping per-client state', async () => {
    const f = await fixture();
    for (let i = 0; i < 30; i++) expect((await f.call('/auth/login')).status).toBe(302);
    expect((await f.call('/auth/login')).status).toBe(429);
    f.advance(2000);
    expect((await f.call('/auth/login')).status).toBe(302);
  });
});

describe('delegated bearer authorization', () => {
  it('permits scoped access by the approved tenant user, including non-browser mutations', async () => {
    const f = await fixture();
    const accessToken = await token({ scp: 'openid access_as_user', azp: otherId });
    const headers = { authorization: `Bearer ${accessToken}` };
    expect((await f.call('/api/sessions', { headers })).status).toBe(200);
    expect((await f.call('/api/sessions', { method: 'POST', headers })).status).toBe(201);
  });

  it.each([
    'wrong-audience', 'wrong-issuer', 'wrong-tenant', 'unapproved-user', 'expired',
    'forged', 'id-token', 'wrong-scope', 'app-principal', 'wrong-version',
  ])('rejects %s', async (failure) => {
    const f = await fixture();
    const claims: JWTPayload = { scp: 'access_as_user' };
    const options: Parameters<typeof token>[1] = {};
    if (failure === 'wrong-audience') options.audience = otherId;
    if (failure === 'wrong-issuer') options.issuer = 'https://evil.example/v2.0';
    if (failure === 'wrong-tenant') claims.tid = otherId;
    if (failure === 'unapproved-user') claims.oid = otherId;
    if (failure === 'expired') options.expires = initialTime / 1000 - 1;
    if (failure === 'forged') options.privateKey = (await generateKeyPair('RS256')).privateKey;
    if (failure === 'id-token') delete claims.scp;
    if (failure === 'wrong-scope') claims.scp = 'access_as_user_extra';
    if (failure === 'app-principal') Object.assign(claims, { idtyp: 'app', roles: ['access_as_user'] });
    if (failure === 'wrong-version') claims.ver = '1.0';
    const response = await f.call('/api/sessions', {
      headers: { authorization: `Bearer ${await token(claims, options)}` },
    });
    expect(response.status).toBe(401);
    expect(f.listSessions).not.toHaveBeenCalled();
  });

  it('does not fall back to a valid browser session when a bearer token is invalid', async () => {
    const f = await fixture();
    expect((await f.call('/api/sessions', {
      headers: { cookie: await f.session(), authorization: 'Bearer invalid' },
    })).status).toBe(401);
  });
});
