import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ConfidentialClientApplication,
  CryptoProvider,
  ResponseMode,
  type AuthorizationCodeRequest,
  type AuthorizationUrlRequest,
} from '@azure/msal-node';
import {
  createRemoteJWKSet,
  EncryptJWT,
  jwtDecrypt,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload,
} from 'jose';

const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_SECONDS = 10 * 60;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const oidcScopes = ['openid', 'profile'];

export interface EntraAuthConfig {
  publicOrigin: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  allowedUserIds: string[];
}

export interface SunsetAuthentication {
  publicOrigin: string;
  /** Return true only when the request may enter the application routes. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

export interface EntraAuthDependencies {
  oidc?: {
    authorizationUrl(request: AuthorizationUrlRequest): Promise<string>;
    redeem(request: AuthorizationCodeRequest): Promise<{ idToken: string }>;
  };
  signingKey?: JWTVerifyGetKey;
  now?: () => number;
}

export function readEntraAuthConfig(env: NodeJS.ProcessEnv = process.env): EntraAuthConfig {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing required authentication configuration: ${name}.`);
    return value;
  };
  const config = {
    publicOrigin: required('SUNSET_CHESS_PUBLIC_ORIGIN'),
    tenantId: required('ENTRA_TENANT_ID'),
    clientId: required('ENTRA_CLIENT_ID'),
    clientSecret: required('ENTRA_CLIENT_SECRET'),
    sessionSecret: required('SUNSET_CHESS_SESSION_SECRET'),
    allowedUserIds: required('ENTRA_ALLOWED_USER_IDS').split(',').map((id) => id.trim()),
  };
  validateConfig(config);
  return config;
}

function validateConfig(config: EntraAuthConfig): void {
  const origin = new URL(config.publicOrigin);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
    || (origin.protocol !== 'https:'
      && !(origin.protocol === 'http:' && loopback.has(origin.hostname)))) {
    throw new Error('SUNSET_CHESS_PUBLIC_ORIGIN must be an HTTPS origin (HTTP only on loopback).');
  }
  if (!uuid.test(config.tenantId) || !uuid.test(config.clientId)
    || !config.allowedUserIds.length || config.allowedUserIds.some((id) => !uuid.test(id))) {
    throw new Error('Entra tenant, client and allowed user IDs must be explicit UUIDs.');
  }
  if (!config.clientSecret
    || !/^[A-Za-z0-9_-]{43}$/.test(config.sessionSecret)
    || Buffer.from(config.sessionSecret, 'base64url').length !== 32
    || Buffer.from(config.sessionSecret, 'base64url').toString('base64url') !== config.sessionSecret) {
    throw new Error('Authentication requires a client secret and a 32-byte base64url session secret.');
  }
}

function cookies(req: IncomingMessage): Map<string, string> {
  const values = new Map<string, string>();
  const header = req.headers.cookie ?? '';
  if (header.length > 8192) throw new Error('Invalid cookies.');
  for (const part of header.split(';')) {
    if (!part.trim()) continue;
    const equals = part.indexOf('=');
    if (equals < 1) throw new Error('Invalid cookies.');
    const name = part.slice(0, equals).trim();
    if (values.has(name)) throw new Error('Ambiguous cookies.');
    values.set(name, part.slice(equals + 1).trim());
  }
  return values;
}

function equal(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown): false {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
  return false;
}

function redirect(res: ServerResponse, destination: string): false {
  res.writeHead(302, { location: destination });
  res.end();
  return false;
}

function page(res: ServerResponse, status: number, message: string): false {
  // Only fixed strings are passed here. No callback parameters or provider errors are reflected.
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Sunset Chess sign-in</title><body><h1>Sunset Chess</h1><p>${message}</p><a href="/auth/login">Sign in with Microsoft</a></body></html>`);
  return false;
}

/**
 * Browser sessions are encrypted, bounded-life cookies, not Entra tokens.
 * The OIDC transaction is likewise cookie-bound; no server-side pending-login map exists.
 * Raw platform/X-MS-* headers and application-only tokens never establish identity.
 */
export function createEntraAuthentication(
  config: EntraAuthConfig,
  dependencies: EntraAuthDependencies = {},
): SunsetAuthentication {
  validateConfig(config);
  const publicOrigin = new URL(config.publicOrigin).origin;
  const tenantId = config.tenantId.toLowerCase();
  const clientId = config.clientId.toLowerCase();
  const authority = `https://login.microsoftonline.com/${tenantId}`;
  const issuer = `${authority}/v2.0`;
  const redirectUri = `${publicOrigin}/auth/callback`;
  const allowed = new Set(config.allowedUserIds.map((id) => id.toLowerCase()));
  const key = Buffer.from(config.sessionSecret, 'base64url');
  const secure = publicOrigin.startsWith('https:');
  const prefix = secure ? '__Host-sunset-' : 'sunset-';
  const sessionName = `${prefix}session`;
  const loginName = `${prefix}login`;
  const now = dependencies.now ?? Date.now;
  const signingKey = dependencies.signingKey
    ?? createRemoteJWKSet(new URL(`${authority}/discovery/v2.0/keys`), {
      timeoutDuration: 5000,
    });
  // A fresh MSAL client per transaction avoids a persistent in-memory token cache.
  const msal = () => new ConfidentialClientApplication({
    auth: { clientId, authority, clientSecret: config.clientSecret },
    system: { loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => undefined } },
  });
  const oidc = dependencies.oidc ?? {
    authorizationUrl: (request: AuthorizationUrlRequest) => msal().getAuthCodeUrl(request),
    redeem: (request: AuthorizationCodeRequest) => msal().acquireTokenByCode(request),
  };
  const crypto = new CryptoProvider();
  const seconds = () => Math.floor(now() / 1000);
  const cookie = (name: string, value: string, maxAge: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const clearLogin = () => cookie(loginName, '', 0);
  const clearSession = () => cookie(sessionName, '', 0);
  const seal = (purpose: string, payload: JWTPayload, expires: number) =>
    new EncryptJWT(payload)
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'JWT' })
      .setIssuer(publicOrigin)
      .setAudience(`sunset-chess:${purpose}`)
      .setIssuedAt(seconds())
      .setExpirationTime(expires)
      .encrypt(key);
  const unseal = async (purpose: string, token: string): Promise<JWTPayload> => {
    const { payload } = await jwtDecrypt(token, key, {
      issuer: publicOrigin,
      audience: `sunset-chess:${purpose}`,
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
      requiredClaims: ['iat', 'exp'],
      maxTokenAge: purpose === 'login' ? LOGIN_SECONDS : SESSION_SECONDS,
      currentDate: new Date(now()),
    });
    return payload;
  };
  const approvedUser = (claims: JWTPayload) => claims.tid === tenantId
    && typeof claims.oid === 'string' && allowed.has(claims.oid.toLowerCase());
  const verifyEntraToken = async (token: string): Promise<JWTPayload> => {
    const { payload } = await jwtVerify(token, signingKey, {
      issuer,
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'tid', 'oid'],
      currentDate: new Date(now()),
    });
    if (!approvedUser(payload) || payload.ver !== '2.0' || payload.idtyp === 'app') {
      throw new Error('Unapproved identity.');
    }
    return payload;
  };
  const sameOrigin = (req: IncomingMessage) => req.headers.origin === publicOrigin
    && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');

  // One bounded, process-wide token bucket; no unbounded attacker-keyed IP map.
  let loginBudget = 30;
  let budgetUpdated = now();
  const startLogin = async (res: ServerResponse): Promise<false> => {
    const current = now();
    loginBudget = Math.min(30, loginBudget + Math.max(0, current - budgetUpdated) / 2000);
    budgetUpdated = current;
    if (loginBudget < 1) {
      res.setHeader('retry-after', '2');
      return json(res, 429, { error: 'Too many sign-in requests. Try again shortly.' });
    }
    loginBudget -= 1;
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const pkce = await crypto.generatePkceCodes();
    try {
      const location = await oidc.authorizationUrl({
        redirectUri, scopes: oidcScopes, responseMode: ResponseMode.QUERY,
        state, nonce, codeChallenge: pkce.challenge, codeChallengeMethod: 'S256',
        prompt: 'select_account',
      });
      res.setHeader('set-cookie', cookie(loginName, await seal('login', {
        state, nonce, verifier: pkce.verifier,
      }, seconds() + LOGIN_SECONDS), LOGIN_SECONDS));
      return redirect(res, location);
    } catch {
      return json(res, 503, { error: 'Microsoft sign-in is temporarily unavailable.' });
    }
  };

  return {
    publicOrigin,
    async handle(req, res, url) {
      res.setHeader('cache-control', 'no-store');
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-content-type-options', 'nosniff');
      let jar: Map<string, string>;
      try {
        jar = cookies(req);
      } catch {
        return json(res, 401, { error: 'Invalid authentication cookies.' });
      }
      if (url.pathname === '/auth/login') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        return startLogin(res);
      }
      if (url.pathname === '/auth/callback') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        res.setHeader('set-cookie', [clearLogin(), clearSession()]);
        try {
          const transaction = await unseal('login', jar.get(loginName) ?? '');
          const code = url.searchParams.get('code');
          if (url.searchParams.has('error') || !code || code.length > 8192
            || url.searchParams.getAll('code').length !== 1
            || url.searchParams.getAll('state').length !== 1
            || !equal(transaction.state, url.searchParams.get('state'))
            || typeof transaction.verifier !== 'string') {
            throw new Error('Invalid authorization response.');
          }
          const result = await oidc.redeem({
            code, codeVerifier: transaction.verifier, redirectUri, scopes: oidcScopes,
          });
          const claims = await verifyEntraToken(result.idToken);
          if (!equal(claims.nonce, transaction.nonce)) throw new Error('Invalid nonce.');
          const expires = Math.min(seconds() + SESSION_SECONDS, claims.exp!);
          res.setHeader('set-cookie', [
            clearLogin(),
            cookie(sessionName, await seal('session', { oid: claims.oid, tid: tenantId }, expires),
              expires - seconds()),
          ]);
          return redirect(res, '/');
        } catch {
          return page(res, 401, 'Sign-in failed or expired, or this account is not approved. Please try again.');
        }
      }
      if (url.pathname === '/auth/logout') {
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST to sign out.' });
        if (!sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
        res.setHeader('set-cookie', [clearSession(), clearLogin()]);
        res.writeHead(303, { location: '/auth/signed-out' });
        res.end();
        return false;
      }
      if (url.pathname === '/auth/signed-out') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        return page(res, 200, 'You are signed out of Sunset Chess. Microsoft may still remember your account.');
      }
      let claims: JWTPayload;
      let isBearer = false;
      try {
        const authorization = req.headers.authorization;
        if (authorization !== undefined) {
          const headerCount = req.rawHeaders.filter((_, i) =>
            i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'authorization').length;
          if (headerCount !== 1 || !/^Bearer [^\s]+$/i.test(authorization)) {
            throw new Error('Invalid authorization.');
          }
          claims = await verifyEntraToken(authorization.slice(7));
          // An ID token (no delegated API scope) or an app role is not API authorization.
          if (typeof claims.scp !== 'string' || !claims.scp.split(' ').includes('access_as_user')) {
            throw new Error('Delegated API scope required.');
          }
          isBearer = true;
        } else {
          claims = await unseal('session', jar.get(sessionName) ?? '');
          if (!approvedUser(claims)) throw new Error('Unapproved session.');
        }
      } catch {
        const browserNavigation = req.method === 'GET'
          && req.headers.accept?.includes('text/html')
          && !url.pathname.startsWith('/api/')
          && !url.pathname.startsWith('/auth/')
          && url.pathname !== '/mcp'
          && !url.pathname.startsWith('/.well-known/');
        if (browserNavigation) return redirect(res, '/auth/login');
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, {
          error: 'Sign-in required. Your session may have expired.',
          code: 'authentication_required', loginUrl: '/auth/login',
        });
      }
      if (!isBearer && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')
        && !sameOrigin(req)) {
        return json(res, 403, { error: 'Same-origin request required.' });
      }
      if (url.pathname === '/auth/session') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        return json(res, 200, {
          authenticated: true, userId: claims.oid, expiresAt: claims.exp! * 1000,
        });
      }
      if (url.pathname.startsWith('/auth/')) return json(res, 404, { error: 'Not found.' });
      return true;
    },
  };
}
