// @vitest-environment node
import { randomBytes, createHash } from 'node:crypto';
import { request, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EncryptJWT, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import {
  createEntraAuthentication,
  readEntraAuthConfig,
  type EntraAuthConfig,
  type EntraAuthDependencies,
} from './auth.js';
import { allowedHostAuthority, allowedOriginValue, createSunsetServer } from './httpServer.js';
import type { ChessRepository } from './repository.js';
import type { Database } from './database.js';
import { PostgresAccessRequestStore, type AccessRequestStore, type AccessIdentity } from './accessRequests.js';
import { testDatabase } from './testDatabase.js';

const { JSDOM }: { JSDOM: new (html: string) => { window: { document: Document } } } =
  createRequire(import.meta.url)('jsdom');

const tenantId = 'f3fd9065-a1e6-491e-959a-c53386be12df';
const clientId = '4806532f-24c4-4f98-8e13-ae36f08bdb73';
const userId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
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
  vi.unstubAllGlobals();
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

async function fixture(
  overrides: Partial<EntraAuthConfig> = {}, accessRequests?: AccessRequestStore,
  defaultTransport = false,
) {
  let time = initialTime;
  let authorization: Parameters<NonNullable<EntraAuthDependencies['oidc']>['authorizationUrl']>[0];
  let nonceOverride: string | undefined;
  let idClaims: JWTPayload = {};
  let tokenOptions: Parameters<typeof token>[1] = {};
  const requesterJwk = {
    ...await exportJWK(keys.publicKey), kid: 'test-key',
    issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
  };
  const redeem = vi.fn<NonNullable<EntraAuthDependencies['oidc']>['redeem']>(async () => ({
    idToken: await token({ nonce: nonceOverride ?? authorization.nonce, ...idClaims }, tokenOptions),
  }));
  const auth = createEntraAuthentication({ ...config, ...overrides }, {
    now: () => time,
    signingKey: async () => keys.publicKey,
    requesterJwks: { keys: [requesterJwk] },
    accessRequests,
    oidc: defaultTransport ? undefined : {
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
  const login = async (path = '/auth/login?returnTo=https://evil.example') => {
    const start = await call(path);
    expect(start.status).toBe(302);
    const pending = start.headers['set-cookie']![0].split(';')[0];
    return {
      pending,
      state: new URL(start.headers.location!).searchParams.get('state')!,
      url: new URL(start.headers.location!),
    };
  };
  const session = async (path?: string) => {
    const { pending, state } = await login(path);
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
    tokenOptions: (value: Parameters<typeof token>[1]) => { tokenOptions = value; },
    keyIssuer: (value: string) => { requesterJwk.issuer = value; },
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

describe('OIDC authorization-code transaction and browser session', () => {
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
    expect(verifier).toBeDefined();
    expect(createHash('sha256').update(verifier!.codeVerifier).digest('base64url')).toBe(args.codeChallenge);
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
      role: 'admin', canWrite: true, canReviewAccess: false,
      displayName: 'Microsoft account', requiresFreshSignIn: true,
    });
    expect(info.headers['cache-control']).toBe('no-store');
    expect(info.body).not.toContain('synthetic-code');
  });

  it('retains signed Microsoft username in legacy approved sessions as display-only metadata', async () => {
    const f = await fixture();
    f.idClaims({ name: 'Synthetic teacher', preferred_username: 'teacher@example.test', email: 'different@example.test' });
    const session = await f.session();
    const result = await f.call('/auth/session', { headers: { cookie: session } });
    expect(JSON.parse(result.body)).toMatchObject({
      displayName: 'teacher@example.test', requiresFreshSignIn: false, userId, role: 'admin',
    });
    expect(result.body).not.toContain('different@example.test');
    expect((await f.call('/auth/session')).body).not.toContain('teacher@example.test');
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

describe('default identity-only OIDC HTTP transport', () => {
  it.each(['legacy', 'common-owner', 'common-requester', 'common-browser-owner', 'tenant-recovery'])(
    'sends exactly openid profile on both legs for %s, with no email claim required', async (scenario) => {
      const { db } = await testDatabase();
      const store = new PostgresAccessRequestStore(db);
      const requester = {
        tenantId: '55555555-2222-4333-8444-555555555555', userId: otherId,
      };
      const usesRequests = scenario !== 'legacy';
      const isRequester = scenario === 'common-requester';
      const isBrowserOwner = scenario === 'common-browser-owner';
      const identity = isRequester || isBrowserOwner ? requester : { tenantId, userId };
      const f = await fixture(usesRequests ? {
        accessRequests: {
          ownerUserId: userId, ...(isBrowserOwner ? { browserIdentity: requester } : {}),
        },
      } : {}, usesRequests ? store : undefined, true);
      const http = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', http);
      const { pending, state, url } = await f.login(
        scenario === 'tenant-recovery' ? '/auth/legacy-login' : '/auth/login',
      );
      const selectedTenant = scenario.startsWith('common') ? 'common' : tenantId;
      const selectedAuthority = `https://login.microsoftonline.com/${selectedTenant}`;
      expect(url.origin + url.pathname).toBe(`${selectedAuthority}/oauth2/v2.0/authorize`);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: clientId, response_type: 'code', redirect_uri: `${origin}/auth/callback`,
        scope: 'openid profile', response_mode: 'query',
        state, nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        code_challenge_method: 'S256', prompt: 'select_account',
      });
      expect(url.searchParams.getAll('scope')).toEqual(['openid profile']);
      expect(pending).not.toContain(state);
      expect(http).not.toHaveBeenCalled();
      const idToken = await token({ tid: identity.tenantId, oid: identity.userId, nonce: url.searchParams.get('nonce') }, {
        issuer: `https://login.microsoftonline.com/${identity.tenantId}/v2.0`,
      });
      http.mockResolvedValueOnce(Response.json({ id_token: idToken }));
      const response = await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
        headers: { cookie: pending },
      });
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(isRequester ? '/auth/access-status' : '/');
      expect(http).toHaveBeenCalledExactlyOnceWith(`${selectedAuthority}/oauth2/v2.0/token`, {
        method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: expect.any(URLSearchParams),
      });
      const form = new URLSearchParams(String(http.mock.calls[0]?.[1]?.body));
      expect(Object.fromEntries(form)).toEqual({
        client_id: clientId, client_secret: config.clientSecret,
        grant_type: 'authorization_code', code: 'synthetic-code',
        redirect_uri: `${origin}/auth/callback`, code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43,128}$/),
        scope: 'openid profile',
      });
      expect(form.getAll('scope')).toEqual(['openid profile']);
      expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
        .toBe(url.searchParams.get('code_challenge'));
      const cookie = response.headers['set-cookie']!.find((header) => !header.includes('Max-Age=0'))!;
      expect(cookie).toContain('; HttpOnly; SameSite=Lax; Max-Age=3600; Secure');
      const headers = { cookie: cookie.split(';')[0] };
      const status = await f.call(isRequester ? '/auth/access-status?format=json' : '/auth/session', { headers });
      expect(JSON.parse(status.body)).toMatchObject(isRequester
        ? { authenticated: true, identity, approved: false, accessStatus: 'pending', owner: false }
        : { authenticated: true, userId: identity.userId, role: 'admin', canWrite: true, canReviewAccess: usesRequests });
      if (isRequester) {
        expect((await f.call('/api/sessions', { headers })).status).toBe(401);
        expect(await store.get(requester)).toMatchObject({ status: 'pending', username: null, email: null });
      } else {
        expect((await f.call('/api/sessions', { headers })).status).toBe(200);
        expect(await store.list(0)).toEqual([]);
      }
      expect(http).toHaveBeenCalledTimes(1);
      expect(f.redeem).not.toHaveBeenCalled();
    },
  );

  it.each([
    'http-error', 'http-redirect', 'oauth-error', 'missing-id-token', 'empty-id-token',
    'non-string-id-token', 'null-body', 'array-body', 'invalid-json', 'network',
  ])('fails closed on token %s without creating a request or session', async (failure) => {
    const { db } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    const saveRequest = vi.spyOn(store, 'request');
    const refreshProfile = vi.spyOn(store, 'refreshProfile');
    const f = await fixture({ accessRequests: { ownerUserId: userId } }, store, true);
    const http = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', http);
    const { pending, state, url } = await f.login();
    const idToken = await token({
      tid: '55555555-2222-4333-8444-555555555555', oid: otherId, nonce: url.searchParams.get('nonce'),
    }, { issuer: 'https://login.microsoftonline.com/55555555-2222-4333-8444-555555555555/v2.0' });
    const body: unknown = failure === 'oauth-error' ? { error: 'invalid_grant', id_token: idToken }
      : failure === 'missing-id-token' ? {}
        : failure === 'empty-id-token' ? { id_token: ' ' }
          : failure === 'non-string-id-token' ? { id_token: 123 }
            : failure === 'null-body' ? null
              : failure === 'array-body' ? [{ id_token: idToken }] : { id_token: idToken };
    if (failure === 'network') {
      http.mockRejectedValueOnce(new Error('Synthetic private provider failure'));
    } else {
      http.mockResolvedValueOnce(failure === 'invalid-json' ? new Response('not-json') : Response.json(body, {
        status: failure === 'http-error' ? 400 : failure === 'http-redirect' ? 302 : 200,
      }));
    }
    const response = await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
      headers: { cookie: pending },
    });
    expect(response.status).toBe(401);
    expect(response.body).toContain('No access request was submitted');
    expect(response.body).toContain('may require administrator consent');
    expect(response.body).not.toContain('Check back soon');
    expect(response.body).not.toContain(idToken);
    expect(response.body).not.toContain('Synthetic private provider failure');
    expect(response.headers.location).toBeUndefined();
    expect(response.headers['set-cookie']).toEqual([expect.stringContaining('Max-Age=0')]);
    expect(saveRequest).not.toHaveBeenCalled();
    expect(refreshProfile).not.toHaveBeenCalled();
    expect(await store.list(0)).toEqual([]);
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe('configured authentication and delegated authorization', () => {
  it('permits scoped access by the approved tenant user, including non-browser mutations', async () => {
    const f = await fixture();
    const accessToken = await token({ scp: 'openid access_as_user', azp: otherId });
    const headers = { authorization: `Bearer ${accessToken}` };
    expect((await f.call('/api/sessions', { headers })).status).toBe(200);
    expect((await f.call('/api/sessions', { method: 'POST', headers })).status).toBe(201);
  });

  async function requestFixture(browserIdentity?: AccessIdentity) {
    const { db } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    const f = await fixture({
      accessRequests: { ownerUserId: userId, ...(browserIdentity ? { browserIdentity } : {}) },
    }, store);
    const signIn = async (
      identity: AccessIdentity,
      path = '/auth/login',
      name = 'Synthetic teacher',
      profile: JWTPayload = {},
    ) => {
      f.idClaims({ ...profile, tid: identity.tenantId, oid: identity.userId, name });
      f.tokenOptions({ issuer: `https://login.microsoftonline.com/${identity.tenantId}/v2.0` });
      const { pending, state } = await f.login(path);
      const response = await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
        headers: { cookie: pending },
      });
      const cookie = (response.headers['set-cookie'] ?? [])
        .filter((header) => !header.includes('Max-Age=0'))
        .map((header) => header.split(';')[0]).join('; ');
      return { response, cookie };
    };
    const ownerSession = async () => {
      f.idClaims({});
      f.tokenOptions({});
      f.keyIssuer('https://login.microsoftonline.com/{tenantid}/v2.0');
      return f.session();
    };
    const submitRequest = (cookie: string) => f.call('/auth/request-access', {
      method: 'POST', headers: { cookie, origin },
    });
    return { ...f, store, signIn, ownerSession, submitRequest };
  }

  describe('opt-in browser access requests', () => {
    const foreignTenant = '55555555-2222-4333-8444-555555555555';
    const consumerTenant = '9188040d-6c67-4c5b-b112-36a304b66dad';
    const requester = { tenantId: foreignTenant, userId: otherId };

    it('requires a complete explicit owner opt-in without broadening the default mode', () => {
      const env = {
        SUNSET_CHESS_PUBLIC_ORIGIN: origin, ENTRA_TENANT_ID: tenantId, ENTRA_CLIENT_ID: clientId,
        ENTRA_CLIENT_SECRET: config.clientSecret, SUNSET_CHESS_SESSION_SECRET: config.sessionSecret,
        ENTRA_ALLOWED_USER_IDS: userId,
      };
      for (const patch of [
        { ENTRA_ACCESS_REQUESTS_ENABLED: 'true' },
        { ENTRA_OWNER_USER_ID: userId },
        { ENTRA_ACCESS_REQUESTS_ENABLED: 'false', ENTRA_OWNER_USER_ID: userId },
        { ENTRA_ACCESS_REQUESTS_ENABLED: 'yes' },
        { ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: otherId },
        { ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: 'teacher@example.test' },
        { ENTRA_OWNER_BROWSER_TENANT_ID: foreignTenant, ENTRA_OWNER_BROWSER_USER_ID: otherId },
        {
          ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
          ENTRA_OWNER_BROWSER_TENANT_ID: foreignTenant,
        },
        {
          ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
          ENTRA_OWNER_BROWSER_USER_ID: otherId,
        },
        {
          ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
          ENTRA_OWNER_BROWSER_TENANT_ID: foreignTenant, ENTRA_OWNER_BROWSER_USER_ID: 'owner@example.test',
        },
        {
          ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
          ENTRA_OWNER_BROWSER_TENANT_ID: 'not-a-tenant', ENTRA_OWNER_BROWSER_USER_ID: otherId,
        },
      ]) expect(() => readEntraAuthConfig({ ...env, ...patch })).toThrow();
      expect(readEntraAuthConfig({ ...env, ENTRA_ACCESS_REQUESTS_ENABLED: 'false' })).toEqual(config);
      const enabled = readEntraAuthConfig({
        ...env, ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
      });
      expect(enabled.accessRequests).toEqual({ ownerUserId: userId });
      expect(() => createEntraAuthentication(enabled)).toThrow('persistent request storage');
      expect(readEntraAuthConfig({
        ...env, ENTRA_ACCESS_REQUESTS_ENABLED: 'true', ENTRA_OWNER_USER_ID: userId,
        ENTRA_OWNER_BROWSER_TENANT_ID: consumerTenant, ENTRA_OWNER_BROWSER_USER_ID: otherId,
      }).accessRequests).toEqual({
        ownerUserId: userId, browserIdentity: { tenantId: consumerTenant, userId: otherId },
      });
    });

    it('offers only standard native Microsoft sign-in before authentication and preserves restrictive CSP', async () => {
      const f = await requestFixture();
      const requestAccess = vi.spyOn(f.store, 'request');
      const landing = await f.call('/', { headers: { accept: 'text/html' } });
      expect(landing.status).toBe(200);
      expect(landing.body).toContain('<a class="primary-action" href="/auth/login">Sign in with Microsoft</a>');
      expect(landing.body).not.toContain('Request access');
      expect(landing.body).not.toContain('Owner /');
      expect(landing.body).not.toContain('Already approved?');
      expect(landing.body).not.toContain('/auth/legacy-login');
      expect(landing.body).not.toMatch(/<form\b/i);
      expect(landing.headers['content-security-policy']).toContain("form-action 'self'");
      expect(landing.headers.location).toBeUndefined();
      const anonymous = new JSDOM(landing.body).window.document;
      expect(anonymous.querySelector('header a')?.getAttribute('href')).toBe('/');
      expect(anonymous.querySelector('.auth-session, .page-nav')).toBeNull();
      const nonce = anonymous.querySelector('style')?.getAttribute('nonce');
      expect(landing.headers['content-security-policy']).toContain(`style-src 'nonce-${nonce}'`);
      expect(landing.headers['content-security-policy']).toContain(`script-src 'nonce-${nonce}'`);
      expect(anonymous.querySelector('script')?.getAttribute('nonce')).toBe(nonce);
      expect(landing.headers['content-security-policy']).not.toContain('unsafe-inline');
      expect(f.redeem).not.toHaveBeenCalled();
      await f.login('/auth/login');
      expect(f.authorization()).toMatchObject({
        authority: 'https://login.microsoftonline.com/common',
        scopes: ['openid', 'profile'], codeChallengeMethod: 'S256',
      });
      const owner = await f.ownerSession();
      expect(f.authorization().authority).toBe('https://login.microsoftonline.com/common');
      expect(f.redeem.mock.lastCall?.[0].authority).toBe(f.authorization().authority);
      const info = await f.call('/auth/session', { headers: { cookie: owner } });
      expect(JSON.parse(info.body).accessRequestsUrl).toBe('/auth/access-requests');
      const selfReview = await f.call(`/auth/access-requests/${tenantId}/${userId}/revoke`, {
        method: 'POST', headers: { cookie: owner, origin },
      });
      expect(selfReview.status).toBe(403);
      expect(await f.store.list(0)).toEqual([]);
      expect(requestAccess).not.toHaveBeenCalled();
    });

    it('shares signed-in welcome/review navigation with escaped actual owner names and safe explicit logout', async () => {
        const f = await requestFixture();
        const owner = await f.signIn({ tenantId, userId }, '/auth/login', 'Synthetic owner', {
          preferred_username: '<Owner & "account">', email: 'display-only@example.test',
        });
        expect(JSON.parse((await f.call('/auth/session', { headers: { cookie: owner.cookie } })).body))
          .toMatchObject({ displayName: '<Owner & "account">', requiresFreshSignIn: false, role: 'admin' });
        for (const path of ['/auth/welcome', '/auth/access-requests']) {
          const response = await f.call(path, { headers: { cookie: owner.cookie } });
          const document = new JSDOM(response.body).window.document;
          expect(document.querySelector('header a[aria-label="Sunset Chess home"]')?.getAttribute('href')).toBe('/');
          expect(document.querySelector('.auth-session summary')?.textContent).toBe('<Owner & "account">');
          expect(document.querySelector('header a[href="/auth/access-requests"]')).not.toBeNull();
          expect(document.querySelector('form[action="/auth/logout"]')?.getAttribute('method')).toBe('post');
          expect(document.querySelector('.auth-session button')?.textContent).toBe('Sign out');
          expect(document.querySelector('Owner')).toBeNull();
          expect(document.querySelector('header')?.textContent).not.toMatch(/Start Camera|Stop Camera/);
          expect(response.body).not.toContain('display-only@example.test');
        }
        expect((await f.call('/auth/logout', { headers: { cookie: owner.cookie } })).status).toBe(405);
        expect((await f.call('/auth/logout', { method: 'POST', headers: { cookie: owner.cookie } })).status).toBe(403);
        expect((await f.call('/auth/logout', { method: 'POST', headers: { cookie: owner.cookie, origin } })).headers.location)
          .toBe('/auth/signed-out');
        const signedOut = new JSDOM((await f.call('/auth/signed-out')).body).window.document;
        expect(signedOut.querySelector('.auth-session, .page-nav')).toBeNull();
      });

    it('uses the current verified own profile for old cookies without changing role/email metadata or exposing admin links to Users', async () => {
        const f = await requestFixture();
        await f.store.request(requester, 'Synthetic current name', { username: 'Current username', email: 'profile@example.test' });
        await f.store.review(requester, 'approved', { tenantId, userId });
        const previous = await f.store.get(requester);
        const older = await new EncryptJWT({ tid: foreignTenant, oid: otherId, displayName: 'Stale cookie name' })
          .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
          .setIssuer(origin).setAudience('sunset-chess:session')
          .setIssuedAt(initialTime / 1000).setExpirationTime(initialTime / 1000 + 3600)
          .encrypt(Buffer.from(config.sessionSecret, 'base64url'));
        const cookie = `__Host-sunset-session=${older}`;
        expect(JSON.parse((await f.call('/auth/session', { headers: { cookie } })).body)).toMatchObject({
          displayName: 'Current username', requiresFreshSignIn: false, role: 'user', canWrite: false,
        });
        const document = new JSDOM((await f.call('/auth/welcome', { headers: { cookie } })).body).window.document;
        expect(document.querySelector('.auth-session summary')?.textContent).toBe('Current username');
        expect(document.querySelector('header a[href="/"]')?.textContent).toContain('Sunset Chess');
        expect(document.querySelector('header a[href="/auth/access-requests"]')).toBeNull();
        expect(await f.store.get(requester)).toEqual(previous);
    });

    it('retains the private tenant-specific recovery route separately from standard owner sign-in', async () => {
      const f = await requestFixture();
      const recovery = await f.session('/auth/legacy-login');
      expect(f.authorization().authority).toBe(`https://login.microsoftonline.com/${tenantId}`);
      expect((await f.call('/api/sessions', { headers: { cookie: recovery } })).status).toBe(200);
      await f.ownerSession();
      expect(f.authorization().authority).toBe('https://login.microsoftonline.com/common');
    });

    it('reports only the current authenticated identity privately without granting club access or resubmitting a request', async () => {
      const f = await requestFixture();
      const requestAccess = vi.spyOn(f.store, 'request');
      const signedIn = await f.signIn(requester);
      const ownStatus = await f.call('/auth/access-status?format=json', { headers: { cookie: signedIn.cookie } });
      expect(ownStatus.status).toBe(200);
      expect(JSON.parse(ownStatus.body)).toEqual({
        authenticated: true, identity: requester, approved: false, accessStatus: 'pending',
        owner: false, signInAuthority: 'common', authenticatedAt: initialTime,
        expiresAt: initialTime + 3600_000,
      });
      expect(ownStatus.headers['cache-control']).toBe('no-store');
      expect(ownStatus.body).not.toContain(config.clientSecret);
      expect(ownStatus.body).not.toContain(userId);
      expect(ownStatus.body).not.toContain(signedIn.cookie);
      expect(await f.store.list(0)).toHaveLength(1);
      expect(requestAccess).toHaveBeenCalledTimes(1);
      expect(f.listSessions).not.toHaveBeenCalled();
      expect((await f.call('/api/sessions', { headers: { cookie: signedIn.cookie } })).status).toBe(401);
      expect((await f.call('/auth/access-status?format=json')).status).toBe(401);
      expect((await f.call('/auth/access-status?format=json', {
        headers: { cookie: `${signedIn.cookie}broken` },
      })).status).toBe(401);
    });

    it('does not promote a consumer pending identity to owner without verified explicit configuration', async () => {
      const f = await requestFixture();
      const consumerIdentity = { tenantId: consumerTenant, userId: otherId };
      const retained = await f.store.request(consumerIdentity, 'Owner display label');
      const common = await f.signIn(consumerIdentity, '/auth/login', 'Owner display label');
      expect(common.response.headers.location).toBe('/auth/access-status');
      const info = await f.call('/auth/access-status?format=json', { headers: { cookie: common.cookie } });
      expect(JSON.parse(info.body)).toMatchObject({
        authenticated: true, approved: false, owner: false,
        identity: consumerIdentity, accessStatus: 'pending', signInAuthority: 'common',
      });
      expect((await f.call('/auth/access-requests', { headers: { cookie: common.cookie } })).status).toBe(401);
      expect(await f.store.get(consumerIdentity)).toEqual(retained);
    });

    it('keeps old not-requested cookies honest and status GETs read-only without a request button', async () => {
      const f = await requestFixture();
      const requestAccess = vi.spyOn(f.store, 'request');
      const older = await new EncryptJWT({ tid: foreignTenant, oid: otherId })
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setIssuer(origin).setAudience('sunset-chess:access')
        .setIssuedAt(initialTime / 1000).setExpirationTime(initialTime / 1000 + 3600)
        .encrypt(Buffer.from(config.sessionSecret, 'base64url'));
      const status = await f.call('/auth/access-status?format=json', {
        headers: { cookie: `__Host-sunset-access=${older}` },
      });
      expect(status.status).toBe(200);
      expect(JSON.parse(status.body)).toMatchObject({
        authenticated: true, approved: false, owner: false, identity: requester,
        accessStatus: 'not_requested', signInAuthority: null, authenticatedAt: null,
      });
      for (let reload = 0; reload < 2; reload += 1) {
        const page = await f.call('/auth/access-status', {
          headers: { cookie: `__Host-sunset-access=${older}` },
        });
        expect(page.status).toBe(200);
        expect(page.body).toContain('No access request has been submitted');
        expect(page.body).toContain('Sign in with Microsoft again to submit one automatically');
        expect(page.body).toContain('<a href="/auth/login">Sign in with Microsoft</a>');
        expect(page.body).not.toContain('Check back soon');
        expect(page.body).not.toContain('Request access');
        expect(new JSDOM(page.body).window.document.querySelector('main form, main button')).toBeNull();
        expect(page.body).toContain('Your name is unavailable. Sign in again to refresh your profile.');
      }
      expect(requestAccess).not.toHaveBeenCalled();
      expect(await f.store.list(0)).toEqual([]);
      expect((await f.submitRequest(`__Host-sunset-access=${older}`)).status).toBe(303);
      expect(requestAccess).toHaveBeenCalledTimes(1);
      expect((await f.store.get(requester))?.status).toBe('pending');
    });

    it('restores an explicitly verified guest-owner browser identity through the STANDARD common sign-in without changing stored decisions', async () => {
      const browserIdentity = { tenantId: consumerTenant, userId: otherId };
      const f = await requestFixture(browserIdentity);
      const retained = await f.store.request(browserIdentity, 'Existing owner request');
      const requestAccess = vi.spyOn(f.store, 'request');
      const common = await f.signIn(browserIdentity);
      expect(f.authorization().authority).toBe('https://login.microsoftonline.com/common');
      expect(common.response.headers.location).toBe('/');
      expect((await f.call('/', { headers: { cookie: common.cookie, accept: 'text/html' } })).body)
        .toContain('id="root"');
      const session = await f.call('/auth/session', { headers: { cookie: common.cookie } });
      expect(session.status).toBe(200);
      expect(JSON.parse(session.body).accessRequestsUrl).toBe('/auth/access-requests');
      const status = await f.call('/auth/access-status?format=json', { headers: { cookie: common.cookie } });
      expect(JSON.parse(status.body)).toMatchObject({
        authenticated: true, approved: true, owner: true, identity: browserIdentity,
        signInAuthority: 'common', authenticatedAt: initialTime,
      });
      const review = await f.call('/auth/access-requests', { headers: { cookie: common.cookie } });
      expect(review.status).toBe(200);
      expect(review.body).toContain('Configured owner');
      expect(review.body).not.toContain(`/auth/access-requests/${consumerTenant}/${otherId}/approve`);
      for (const action of ['deny', 'revoke', 'role/user']) {
        expect((await f.call(`/auth/access-requests/${consumerTenant}/${otherId}/${action}`, {
          method: 'POST', headers: { cookie: common.cookie, origin },
        })).status).toBe(403);
      }
      expect(await f.store.get(browserIdentity)).toEqual({ ...retained, displayName: 'Synthetic teacher' });
      expect(requestAccess).not.toHaveBeenCalled();
      const agentToken = await token(
        { tid: consumerTenant, oid: otherId, scp: 'access_as_user' },
        { issuer: `https://login.microsoftonline.com/${consumerTenant}/v2.0` },
      );
      expect((await f.call('/mcp', {
        method: 'POST', headers: { authorization: `Bearer ${agentToken}` },
      })).status).toBe(401);
      const differentRealm = await f.signIn({ tenantId: foreignTenant, userId: otherId });
      expect(differentRealm.response.headers.location).toBe('/auth/access-status');
      expect((await f.call('/auth/access-requests', { headers: { cookie: differentRealm.cookie } })).status).toBe(401);
      const originalOwner = await f.ownerSession();
      expect((await f.call('/auth/access-requests', { headers: { cookie: originalOwner } })).status).toBe(200);
    });

    it.each([tenantId, foreignTenant, consumerTenant])(
      'gates %s requests through approval and rechecks revocation on existing browser sessions',
      async (requesterTenant) => {
        const f = await requestFixture();
        const requestAccess = vi.spyOn(f.store, 'request');
        const identity = { ...requester, tenantId: requesterTenant };
        if (requesterTenant === consumerTenant) {
          f.keyIssuer(`https://login.microsoftonline.com/${consumerTenant}/v2.0`);
        }
        const pending = await f.signIn(identity, '/auth/login', '<script>alert("teacher")</script>');
        expect(pending.response.status).toBe(302);
        expect(pending.response.headers.location).toBe('/auth/access-status');
        expect(f.redeem.mock.lastCall?.[0].authority).toBe('https://login.microsoftonline.com/common');
        const saved = await f.store.get(identity);
        expect(saved).toMatchObject({ ...identity, status: 'pending', displayName: '<script>alert("teacher")</script>' });
        expect(requestAccess).toHaveBeenCalledTimes(1);
        const unapproved = await f.call('/auth/access-status', { headers: { cookie: pending.cookie } });
        expect(unapproved.body).toContain('An access request has been submitted for administrator review');
        expect(unapproved.body).toContain('Check back soon');
        expect(unapproved.body).not.toContain('Request access');
        const pendingDocument = new JSDOM(unapproved.body).window.document;
        expect(pendingDocument.querySelector('main form, main button')).toBeNull();
        expect(pendingDocument.querySelector('form[action="/auth/logout"]')?.getAttribute('method')).toBe('post');
        expect(pendingDocument.querySelector('.page-nav')?.textContent).not.toContain('Settings');
        expect(pendingDocument.querySelector('.page-nav')?.textContent).toContain('<script>alert("teacher")</script>');
        expect(unapproved.body).not.toContain('<script>alert("teacher")</script>');
        expect((await f.call('/auth/request-access', { headers: { cookie: pending.cookie } })).status).toBe(302);
        const stillPending = await f.signIn(identity, '/auth/login', '<script>alert("teacher")</script>');
        expect(stillPending.response.headers.location).toBe('/auth/access-status');
        expect(await f.store.get(identity)).toEqual(saved);
        expect(requestAccess).toHaveBeenCalledTimes(1);
        const rejectedRequestOrigins: Record<string, string>[] = [
          {}, { origin: 'https://evil.example' }, { origin, 'sec-fetch-site': 'cross-site' },
        ];
        for (const headers of rejectedRequestOrigins) {
          expect((await f.call('/auth/request-access', {
            method: 'POST', headers: { cookie: pending.cookie, ...headers },
          })).status).toBe(403);
        }
        expect(await f.store.get(identity)).toEqual(saved);
        expect((await f.call('/auth/request-access', { method: 'POST', headers: { origin } })).status).toBe(401);
        expect((await f.submitRequest(pending.cookie)).status).toBe(303);
        expect((await f.submitRequest(pending.cookie)).status).toBe(303);
        expect((await f.call('/auth/access-status', { headers: { cookie: pending.cookie } })).body)
          .toContain('Check back soon');
        expect(requestAccess).toHaveBeenCalledTimes(1);
        for (const path of ['/api/sessions', '/api/contract', '/.well-known/sunset-chess-contract', '/assets/app.js', '/mcp']) {
          expect((await f.call(path, {
            method: path === '/mcp' ? 'POST' : 'GET', headers: { cookie: pending.cookie, origin },
          })).status, path).toBe(401);
        }
        expect(f.listSessions).not.toHaveBeenCalled();
        const owner = await f.ownerSession();
        const review = await f.call('/auth/access-requests', { headers: { cookie: owner } });
        expect(review.status).toBe(200);
        expect(review.body).toContain('&lt;script&gt;alert(&quot;teacher&quot;)&lt;/script&gt;');
        expect(review.body).not.toContain('<script>');
        expect(review.headers['content-security-policy']).toContain("form-action 'self'");
        const base = `/auth/access-requests/${identity.tenantId}/${identity.userId}`;
        expect(review.body).toContain(`<form method="post" action="${base}/approve">`);
        expect((await f.call(`${base}/approve`, { headers: { cookie: owner } })).status).toBe(405);
        const rejectedOrigins: Record<string, string>[] = [
          {}, { origin, 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example' },
        ];
        for (const headers of rejectedOrigins) {
          expect((await f.call(`${base}/approve`, {
            method: 'POST', headers: { cookie: owner, ...headers },
          })).status).toBe(403);
        }
        expect((await f.store.get(identity))?.status).toBe('pending');
        expect((await f.call(`${base}/approve`, {
          method: 'POST', headers: { cookie: owner, origin },
        })).status).toBe(302);
        const approvedRecord = await f.store.get(identity);
        const returning = await f.signIn(identity, '/auth/login', '<script>alert("teacher")</script>');
        expect(returning.response.headers.location).toBe('/');
        expect((await f.call('/api/sessions', { headers: { cookie: returning.cookie } })).status).toBe(200);
        expect(await f.store.get(identity)).toEqual(approvedRecord);
        expect(requestAccess).toHaveBeenCalledTimes(1);
        const upgrade = await f.call('/auth/access-status', { headers: { cookie: pending.cookie } });
        expect(upgrade.headers.location).toBe('/');
        const browser = upgrade.headers['set-cookie']!.find((header) =>
          header.startsWith('__Host-sunset-session='))!.split(';')[0];
        expect((await f.call('/api/sessions', { headers: { cookie: browser } })).status).toBe(200);
        const dashboard = await f.call('/', { headers: { cookie: browser, accept: 'text/html' } });
        expect(dashboard.status).toBe(200);
        expect(dashboard.body).toContain('id="root"');
        expect(JSON.parse((await f.call('/auth/session', { headers: { cookie: browser } })).body)
          .accessRequestsUrl).toBeUndefined();
        for (const path of ['/auth/access-requests', `${base}/deny`]) {
          expect((await f.call(path, {
            method: path.endsWith('/deny') ? 'POST' : 'GET', headers: { cookie: browser, origin },
          })).status).toBe(403);
        }
        const delegated = await token(
          { tid: identity.tenantId, oid: identity.userId, scp: 'access_as_user' },
          { issuer: `https://login.microsoftonline.com/${identity.tenantId}/v2.0` },
        );
        expect((await f.call('/api/sessions', {
          headers: { authorization: `Bearer ${delegated}`, cookie: browser },
        })).status).toBe(401);
        expect((await f.call(`${base}/revoke`, {
          method: 'POST', headers: { cookie: owner, origin },
        })).status).toBe(302);
        for (const path of ['/api/sessions', '/api/contract', '/assets/app.js', '/mcp', '/auth/session']) {
          const response = await f.call(path, {
            method: path === '/mcp' ? 'POST' : 'GET', headers: { cookie: browser, origin },
          });
          expect(response.status, path).toBe(403);
          expect(JSON.parse(response.body).code).toBe('access_revoked');
        }
        const repeated = await f.signIn(identity);
        const revoked = await f.call('/auth/access-status', { headers: { cookie: repeated.cookie } });
        expect(revoked.status).toBe(403);
        expect(revoked.body).toContain('Access revoked');
        expect(revoked.body).not.toContain('Request access');
        expect(revoked.body).not.toContain('Check back soon');
        expect(requestAccess).toHaveBeenCalledTimes(1);
        expect(await f.store.list(0)).toHaveLength(1);
      },
    );

    it('automatically submits a new request but never resets a denial on subsequent sign-in or POST', async () => {
      const f = await requestFixture();
      const requestAccess = vi.spyOn(f.store, 'request');
      const signIn = await f.signIn(requester);
      expect((await f.store.get(requester))?.status).toBe('pending');
      expect((await f.call('/auth/access-status', { headers: { cookie: signIn.cookie } })).body)
        .toContain('An access request has been submitted for administrator review');
      await f.submitRequest(signIn.cookie);
      const owner = await f.ownerSession();
      await f.call(`/auth/access-requests/${foreignTenant}/${otherId}/deny`, {
        method: 'POST', headers: { cookie: owner, origin },
      });
      const denied = await f.store.get(requester);
      const repeated = await f.signIn(requester);
      expect((await f.submitRequest(repeated.cookie)).status).toBe(303);
      const status = await f.call('/auth/access-status', { headers: { cookie: repeated.cookie } });
      expect(status.status).toBe(403);
      expect(status.body).toContain('Access request denied');
      expect(status.body).not.toContain('Check back soon');
      expect(status.body).not.toContain('Request access');
      expect(await f.store.get(requester)).toEqual(denied);
      expect(requestAccess).toHaveBeenCalledTimes(1);
      expect(await f.store.list(0)).toHaveLength(1);
      expect((await f.call('/api/sessions', { headers: { cookie: repeated.cookie } })).status).toBe(401);
    });

    it('does not treat a matching object ID in another tenant as the owner', async () => {
      const f = await requestFixture();
      const otherOwner = { tenantId: foreignTenant, userId };
      const pending = await f.signIn(otherOwner);
      expect((await f.store.get(otherOwner))?.status).toBe('pending');
      expect((await f.call('/auth/access-requests', { headers: { cookie: pending.cookie } })).status).toBe(401);
    });

    it('preserves full legacy allowlisted browser access as Admin without creating requests', async () => {
      const { db } = await testDatabase();
      const store = new PostgresAccessRequestStore(db);
      const requestAccess = vi.spyOn(store, 'request');
      const f = await fixture({
        allowedUserIds: [userId, otherId], accessRequests: { ownerUserId: userId },
      }, store);
      f.idClaims({ oid: otherId });
      const session = await f.session();
      expect((await f.call('/api/sessions', { headers: { cookie: session } })).status).toBe(200);
      expect((await f.call('/auth/access-requests', { headers: { cookie: session } })).status).toBe(200);
      expect(JSON.parse((await f.call('/auth/session', { headers: { cookie: session } })).body)
        .accessRequestsUrl).toBe('/auth/access-requests');
      expect(requestAccess).not.toHaveBeenCalled();
      expect(await store.list(0)).toEqual([]);
    });

    it('does not replace separately allowlisted delegated permissions with browser roles or approvals', async () => {
      const { db } = await testDatabase();
      const store = new PostgresAccessRequestStore(db);
      const identity = { tenantId, userId: otherId };
      await store.request(identity, 'Allowlisted delegated principal');
      await store.review(identity, 'approved', { tenantId, userId });
      const f = await fixture({
        allowedUserIds: [userId, otherId], accessRequests: { ownerUserId: userId },
      }, store);
      f.idClaims({ oid: otherId });
      const browser = await f.session();
      const browserWrite = () => f.call('/api/sessions', {
        method: 'POST', headers: { cookie: browser, origin },
      });
      expect((await browserWrite()).status).toBe(403);
      const delegated = await token({ oid: otherId, scp: 'access_as_user' });
      const delegatedWrite = () => f.call('/api/sessions', {
        method: 'POST', headers: { authorization: `Bearer ${delegated}` },
      });
      expect((await delegatedWrite()).status).toBe(201);
      await store.review(identity, 'revoked', { tenantId, userId });
      expect((await browserWrite()).status).toBe(403);
      expect((await delegatedWrite()).status).toBe(201);
      const noScope = await token({ oid: otherId });
      expect((await f.call('/api/sessions', {
        headers: { authorization: `Bearer ${noScope}` },
      })).status).toBe(401);
    });

    it('renders the branded access table with signed display labels, exact actions and icon-only role gears', async () => {
      const f = await requestFixture();
      await f.signIn(requester, '/auth/login', '<Teacher>', {
        preferred_username: '<Username>', email: '<mail>@example.test',
      });
      const denied = { ...requester, userId: '22222222-2222-4333-8444-555555555555' };
      const approved = { ...requester, userId: '33333333-2222-4333-8444-555555555555' };
      const revoked = { ...requester, userId: '44444444-2222-4333-8444-555555555555' };
      for (const [identity, name] of [[denied, 'Denied account'], [approved, 'Approved account'], [revoked, 'Revoked account']] as const) {
        await f.store.request(identity, name);
        await f.store.review(identity, 'approved', { tenantId, userId });
      }
      await f.store.review(denied, 'denied', { tenantId, userId });
      await f.store.review(revoked, 'revoked', { tenantId, userId });
      const ownerIdentity = { tenantId, userId };
      await f.store.request(ownerIdentity, 'Configured owner');
      const owner = await f.ownerSession();
      const response = await f.call('/auth/access-requests', { headers: { cookie: owner } });
      const document = new JSDOM(response.body).window.document;
      expect(document.querySelector('header .brand-name')?.textContent).toBe('Sunset Chess');
      expect(document.querySelector('header a[aria-label="Sunset Chess home"]')?.getAttribute('href')).toBe('/');
      expect([...document.querySelectorAll('th')].map((header) => header.textContent))
        .toEqual(['Username', 'Email', 'Status', 'Role', 'Actions']);
      expect(document.querySelector('article')).toBeNull();
      const rows = [...document.querySelectorAll('tbody tr')];
      const row = (name: string) => rows.find((element) => element.firstElementChild?.textContent === name)!;
      const buttons = (name: string) => [...row(name).querySelectorAll('button')].map((button) => button.textContent);
      expect(row('<Username>').children[1].textContent).toBe('<mail>@example.test');
      expect(response.body).not.toContain('<Username>');
      expect(response.body).not.toContain('<mail>');
      expect(buttons('<Username>')).toEqual(['Approve', 'Deny']);
      expect(row('Denied account').children[2].textContent).toBe('Denied');
      expect(buttons('Denied account')).toEqual(['Approve']);
      expect(buttons('Revoked account')).toEqual(['Approve', 'Deny']);
      expect(row('Approved account').children[1].textContent).toBe('Not provided');
      expect(row('Approved account').children[3].textContent).toBe('User');
      const gear = row('Approved account').querySelector('summary')!;
      expect(gear.textContent).toBe('⚙');
      expect(gear.getAttribute('aria-label')).toBe('Edit role for Approved account');
      expect(gear.closest('details')).not.toBeNull();
      expect(row('Microsoft account').children[3].textContent).toBe('Admin');
      expect(row('Microsoft account').querySelector('summary, button')).toBeNull();
      for (const element of rows) expect(element.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      const saved = await f.store.get(requester);
      const refreshed = await f.signIn(requester);
      const beforeStatusRead = await f.store.get(requester);
      await f.call('/auth/access-status?format=json', { headers: { cookie: refreshed.cookie } });
      await f.call('/auth/access-status', { headers: { cookie: refreshed.cookie } });
      expect(await f.store.get(requester)).toEqual(beforeStatusRead);
      expect(await f.store.get(requester)).toMatchObject({
        status: saved!.status, requestedAt: saved!.requestedAt, email: null, username: null,
      });
      expect(await f.store.list(0)).toHaveLength(5);
    });

    it('enforces User reads/Admin writes, current-session role changes, owner protection and unchanged delegated gates', async () => {
      const f = await requestFixture();
      const pending = await f.signIn(requester);
      const owner = await f.ownerSession();
      const base = `/auth/access-requests/${requester.tenantId}/${requester.userId}`;
      const review = (path: string, cookie = owner) => f.call(path, {
        method: 'POST', headers: { cookie, origin },
      });
      expect((await review(`${base}/role/admin`)).status).toBe(409);
      expect((await f.store.get(requester))?.status).toBe('pending');
      expect((await review(`${base}/approve`)).status).toBe(302);
      const browser = (await f.signIn(requester)).cookie;
      const sessionInfo = async () => JSON.parse((await f.call('/auth/session', { headers: { cookie: browser } })).body);
      expect(await sessionInfo()).toMatchObject({ role: 'user', canWrite: false, canReviewAccess: false });
      expect((await f.call('/api/sessions', { headers: { cookie: browser } })).status).toBe(200);
      for (const [method, path] of [
        ['POST', '/api/sessions'], ['POST', '/api/players'], ['PATCH', '/api/players/1000'],
        ['DELETE', '/api/players/1000'], ['PUT', '/api/players/1000/scanning-identifier'],
        ['POST', '/api/check-ins'], ['POST', '/api/sessions/1/check-ins'],
        ['POST', '/api/sessions/1/players/1000/check-out'], ['POST', '/api/players/1000/move'],
        ['POST', '/api/games'], ['PATCH', '/api/games/1/result'], ['POST', '/api/games/1/start'],
        ['PATCH', '/api/games/1/seats/black'], ['DELETE', '/api/games/1'],
        ['POST', '/api/sessions/1/close'], ['PATCH', '/api/sessions/1'], ['DELETE', '/api/sessions/1'],
        ['POST', '/api/resources/player'], ['PATCH', '/api/resources/player/1000'], ['DELETE', '/api/resources/player/1000'],
      ]) {
        const response = await f.call(path, { method, headers: { cookie: browser, origin } });
        expect(response.status, `${method} ${path}`).toBe(403);
        expect(JSON.parse(response.body).code).toBe('read_only');
      }
      const mcp = (body: unknown, cookie = browser) => f.call('/mcp', {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(body),
      });
      const protocol = { jsonrpc: '2.0', id: 1 };
      const discovery = await mcp({ ...protocol, method: 'tools/list' });
      expect(discovery.status).toBe(200);
      const rpcBody = JSON.parse(discovery.body.startsWith('event:')
        ? discovery.body.split('\n').find((line) => line.startsWith('data: '))!.slice(6)
        : discovery.body);
      for (const tool of rpcBody.result.tools.filter((tool: { annotations?: { readOnlyHint?: boolean } }) => !tool.annotations?.readOnlyHint)) {
        expect((await mcp({ ...protocol, method: 'tools/call', params: { name: tool.name, arguments: {} } })).status, tool.name)
          .toBe(403);
      }
      const read = await mcp({ ...protocol, method: 'tools/call', params: { name: 'club-session-list', arguments: {} } });
      expect(read.status).toBe(200);
      expect(read.body).toContain('Synthetic club session');
      for (const body of [
        [{ ...protocol, method: 'tools/call', params: { name: 'player-create' } }],
        { ...protocol, method: 'tools/call', params: { name: 'future-write-tool' } },
      ]) expect((await mcp(body)).status).toBe(403);
      expect((await review(`${base}/role/admin`, browser)).status).toBe(403);
      expect((await review(`${base}/role/admin`, pending.cookie)).status).toBe(401);
      expect((await review(`${base}/role/admin`)).status).toBe(302);
      expect(await sessionInfo()).toMatchObject({ role: 'admin', canWrite: true, canReviewAccess: true });
      expect((await f.call('/api/sessions', { method: 'POST', headers: { cookie: browser, origin } })).status).toBe(201);
      const another = { ...requester, userId: '22222222-2222-4333-8444-555555555555' };
      await f.store.request(another, 'Another pending');
      const anotherBase = `/auth/access-requests/${another.tenantId}/${another.userId}`;
      expect((await review(`${anotherBase}/approve`, browser)).status).toBe(302);
      expect((await f.store.get(another))?.role).toBe('user');
      for (const action of ['deny', 'revoke', 'role/user']) {
        expect((await review(`/auth/access-requests/${tenantId}/${userId}/${action}`, browser)).status).toBe(403);
      }
      const foreignAgent = await token(
        { ...{ tid: requester.tenantId, oid: requester.userId }, scp: 'access_as_user' },
        { issuer: `https://login.microsoftonline.com/${requester.tenantId}/v2.0` },
      );
      expect((await f.call('/api/sessions', { method: 'POST', headers: { authorization: `Bearer ${foreignAgent}` } })).status).toBe(401);
      expect((await review(`${base}/role/user`, browser)).status).toBe(302);
      expect(await sessionInfo()).toMatchObject({ role: 'user', canWrite: false, canReviewAccess: false });
      expect((await review(`${anotherBase}/deny`, browser)).status).toBe(403);
      expect((await mcp({ ...protocol, method: 'tools/call', params: { name: 'club-session-create', arguments: {} } })).status).toBe(403);
      await review(`${base}/revoke`);
      expect((await f.call('/api/sessions', { headers: { cookie: browser } })).status).toBe(403);
      const delegated = await token({ scp: 'access_as_user' });
      expect((await f.call('/api/sessions', { method: 'POST', headers: { authorization: `Bearer ${delegated}` } })).status).toBe(201);
    });

    it.each(['issuer', 'key-issuer', 'missing-key-issuer', 'nonce', 'audience', 'expired', 'app-only', 'tenant', 'forged', 'state', 'provider-error', 'redemption'])(
      'rejects invalid common %s without creating a pending request', async (failure) => {
        const f = await requestFixture();
        f.idClaims({ tid: foreignTenant, oid: otherId, ...(failure === 'app-only' ? { idtyp: 'app' } : {}) });
        const options: Parameters<typeof token>[1] = {
          issuer: `https://login.microsoftonline.com/${failure === 'issuer' ? tenantId : foreignTenant}/v2.0`,
          ...(failure === 'audience' ? { audience: otherId } : {}),
          ...(failure === 'expired' ? { expires: initialTime / 1000 - 1 } : {}),
        };
        if (failure === 'forged') options.privateKey = (await generateKeyPair('RS256')).privateKey;
        f.tokenOptions(options);
        if (failure === 'key-issuer') f.keyIssuer(`https://login.microsoftonline.com/${consumerTenant}/v2.0`);
        if (failure === 'missing-key-issuer') f.keyIssuer('');
        if (failure === 'nonce') f.nonce('invalid');
        if (failure === 'tenant') f.idClaims({ tid: 'not-a-uuid', oid: otherId });
        if (failure === 'redemption') f.redeem.mockRejectedValueOnce(new Error('Synthetic provider failure'));
        const { pending, state } = await f.login('/auth/login');
        const response = await f.call(`/auth/callback?code=synthetic-code&state=${failure === 'state' ? 'invalid' : state}${failure === 'provider-error' ? '&error=access_denied' : ''}`, {
          headers: { cookie: pending },
        });
        expect(response.status).toBe(401);
        expect(response.body).toContain('No access request was submitted');
        expect(response.body).not.toContain('Check back soon');
        expect(await f.store.list(0)).toEqual([]);
      },
    );

    it('keeps the ten-minute transaction expiry and allows a fresh request afterward', async () => {
      const f = await requestFixture();
      const { pending, state } = await f.login('/auth/login');
      f.advance(601_000);
      const expired = await f.call(`/auth/callback?code=synthetic-code&state=${state}`, {
        headers: { cookie: pending },
      });
      expect(expired.status).toBe(401);
      expect(f.redeem).not.toHaveBeenCalled();
      expect(await f.store.list(0)).toEqual([]);
      f.tokenOptions({ expires: initialTime / 1000 + 3600 });
      const signedIn = await f.signIn(requester);
      expect(signedIn.response.status).toBe(302);
      expect((await f.store.get(requester))?.status).toBe('pending');
    });

    it.each(['get', 'request'] as const)('surfaces callback storage %s outages without issuing an access cookie or reporting success', async (operation) => {
      const f = await requestFixture();
      vi.spyOn(f.store, operation).mockRejectedValueOnce(new Error('Synthetic database outage'));
      const signedIn = await f.signIn(requester);
      expect(signedIn.response.status).toBe(500);
      expect(JSON.parse(signedIn.response.body).error).toBe('Synthetic database outage');
      expect(signedIn.response.headers.location).toBeUndefined();
      expect(signedIn.cookie).toBe('');
      expect(signedIn.response.body).not.toContain('Check back soon');
      expect(signedIn.response.body).not.toContain('No access request was submitted');
      expect(await f.store.get(requester)).toBeNull();
      const retried = await f.signIn(requester);
      expect(retried.response.headers.location).toBe('/auth/access-status');
      expect((await f.store.get(requester))?.status).toBe('pending');
    });

    it.each(['approved', 'pending', 'denied', 'revoked'] as const)('uses the saved %s decision when a request races the callback status read', async (status) => {
      const f = await requestFixture();
      await f.store.request(requester, 'Synthetic teacher');
      if (status === 'revoked') {
        await f.store.review(requester, 'approved', { tenantId, userId });
      }
      if (status !== 'pending') {
        await f.store.review(requester, status, { tenantId, userId });
      }
      const saved = await f.store.get(requester);
      vi.spyOn(f.store, 'get').mockResolvedValueOnce(null);
      const requestAccess = vi.spyOn(f.store, 'request');
      const signedIn = await f.signIn(requester);
      expect(signedIn.response.status).toBe(302);
      expect(signedIn.response.headers.location).toBe(status === 'approved' ? '/' : '/auth/access-status');
      expect(requestAccess).toHaveBeenCalledTimes(1);
      expect(await f.store.get(requester)).toEqual(saved);
      const page = await f.call('/auth/access-status', { headers: { cookie: signedIn.cookie } });
      if (status === 'approved') {
        expect(page.headers.location).toBe('/');
      } else {
        expect(page.status).toBe(status === 'pending' ? 200 : 403);
        expect(page.body).toContain(status === 'pending' ? 'Check back soon'
          : status === 'denied' ? 'Access request denied' : 'Access revoked');
        expect(page.body).not.toContain('Request access');
        if (status !== 'pending') expect(page.body).not.toContain('Check back soon');
      }
    });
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
