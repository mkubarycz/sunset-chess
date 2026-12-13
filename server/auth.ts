import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PageHeader, ServerNavigation } from './PageHeader.js';
import { CryptoProvider } from '@azure/msal-node';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeJwt,
  EncryptJWT,
  jwtDecrypt,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload,
  type JSONWebKeySet,
} from 'jose';
import type { AccessIdentity, AccessProfile, AccessRequestStore, AccessRole, AccessStatus } from './accessRequests.js';
import { ConflictError, NotFoundError } from './errors.js';

const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_SECONDS = 10 * 60;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const oidcScopes = ['openid', 'profile'];
const shellStyles = readFileSync(new URL('../public/page-shell.css', import.meta.url), 'utf8');
const shellScript = readFileSync(new URL('../public/page-shell.js', import.meta.url), 'utf8');
type NavigationIdentity = Parameters<typeof ServerNavigation>[0];

export interface EntraAuthConfig {
  publicOrigin: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  allowedUserIds: string[];
  accessRequests?: { ownerUserId: string; browserIdentity?: AccessIdentity };
}

export interface SunsetAuthentication {
  publicOrigin: string;
  /** Return true only when the request may enter the application routes. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  canWrite(req: IncomingMessage): boolean;
}

export interface EntraAuthDependencies {
  oidc?: {
    authorizationUrl(request: {
      authority: string; redirectUri: string; scopes: string[];
      state: string; nonce: string; codeChallenge: string;
      codeChallengeMethod: 'S256'; responseMode: 'query'; prompt: 'select_account';
    }): Promise<string>;
    redeem(request: {
      authority: string; redirectUri: string; scopes: string[];
      code: string; codeVerifier: string;
    }): Promise<{ idToken: string }>;
  };
  signingKey?: JWTVerifyGetKey;
  requesterJwks?: JSONWebKeySet;
  accessRequests?: AccessRequestStore;
  now?: () => number;
}

export function readEntraAuthConfig(env: NodeJS.ProcessEnv = process.env): EntraAuthConfig {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing required authentication configuration: ${name}.`);
    return value;
  };
  const enabled = env.ENTRA_ACCESS_REQUESTS_ENABLED?.trim();
  const ownerUserId = env.ENTRA_OWNER_USER_ID?.trim();
  const browserTenantId = env.ENTRA_OWNER_BROWSER_TENANT_ID?.trim();
  const browserUserId = env.ENTRA_OWNER_BROWSER_USER_ID?.trim();
  if ((enabled !== undefined && enabled !== 'true' && enabled !== 'false')
    || (enabled === 'true' && !ownerUserId)
    || (env.ENTRA_OWNER_USER_ID !== undefined && enabled !== 'true')) {
    throw new Error('Access requests require ENTRA_ACCESS_REQUESTS_ENABLED=true and ENTRA_OWNER_USER_ID together.');
  }
  if ((env.ENTRA_OWNER_BROWSER_TENANT_ID !== undefined || env.ENTRA_OWNER_BROWSER_USER_ID !== undefined)
    && (enabled !== 'true' || !browserTenantId || !browserUserId)) {
    throw new Error('A verified browser owner requires both ENTRA_OWNER_BROWSER_TENANT_ID and ENTRA_OWNER_BROWSER_USER_ID with access requests enabled.');
  }
  const config: EntraAuthConfig = {
    publicOrigin: required('SUNSET_CHESS_PUBLIC_ORIGIN'),
    tenantId: required('ENTRA_TENANT_ID'),
    clientId: required('ENTRA_CLIENT_ID'),
    clientSecret: required('ENTRA_CLIENT_SECRET'),
    sessionSecret: required('SUNSET_CHESS_SESSION_SECRET'),
    allowedUserIds: required('ENTRA_ALLOWED_USER_IDS').split(',').map((id) => id.trim()),
    ...(enabled === 'true' && ownerUserId ? {
      accessRequests: {
        ownerUserId,
        ...(browserTenantId && browserUserId ? {
          browserIdentity: { tenantId: browserTenantId, userId: browserUserId },
        } : {}),
      },
    } : {}),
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
  const owner = config.accessRequests?.ownerUserId;
  if (owner !== undefined && (!uuid.test(owner)
    || !config.allowedUserIds.some((id) =>
      id.toLowerCase() === owner.toLowerCase()))) {
    throw new Error('The explicit access-request owner must be an approved home-tenant user UUID.');
  }
  const browserOwner = config.accessRequests?.browserIdentity;
  if (browserOwner && (!uuid.test(browserOwner.tenantId) || !uuid.test(browserOwner.userId))) {
    throw new Error('The verified browser owner tenant and user IDs must be explicit UUIDs.');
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

function redirect(res: ServerResponse, destination: string, status: 302 | 303 = 302): false {
  res.writeHead(status, { location: destination });
  res.end();
  return false;
}

function page(res: ServerResponse, status: number, message: string): false {
  // Only fixed strings are passed here. No callback parameters or provider errors are reflected.
  return accessPage(res, status, `<h1>Sunset Chess sign-in</h1><p>${message}</p><a href="/auth/login">Sign in with Microsoft</a>`);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function accessPage(res: ServerResponse, status: number, body: string, identity?: NavigationIdentity): false {
  const nonce = randomBytes(18).toString('base64url');
  const header = identity
    ? renderToStaticMarkup(createElement(ServerNavigation, identity))
    : renderToStaticMarkup(createElement(PageHeader));
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    // Same-origin forms must retain Origin evidence for the POST CSRF check.
    'referrer-policy': 'same-origin',
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sunset Chess access</title>
<style nonce="${nonce}">${shellStyles}
*{box-sizing:border-box}body{line-height:1.5;margin:0;min-width:320px;background:radial-gradient(circle at 48% -15%,rgba(232,111,54,.16),transparent 38rem),var(--ink-950)}.page-shell{max-width:74rem;margin:auto;padding:10px 16px}main{padding:2rem 18px}a{color:var(--amber-bright)}button,.primary-action{font:inherit;background:var(--amber-bright);color:#17100b;border:0;border-radius:var(--radius-sm);padding:.7rem 1rem;cursor:pointer;text-decoration:none}.primary-action{display:inline-block;margin:.4rem 0}h1,h2{font-family:Georgia,serif}main>nav{display:inline-block;margin:.4rem .8rem .4rem 0}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:left}caption{text-align:left;margin:1rem 0;color:var(--muted)}th,td{padding:.9rem;overflow-wrap:anywhere}thead{border-bottom:1px solid var(--line)}tbody tr:nth-child(even){background:rgba(255,255,255,.035)}th{color:var(--amber-bright)}td:first-child{font-weight:600}td summary{cursor:pointer;padding:.4rem .7rem;width:fit-content;font-size:1.4rem}td details form{display:block;margin:.4rem 0}button:hover{filter:brightness(1.15)}@media(max-width:720px){main{padding:1rem 0}}
</style></head><body><div class="page-shell">${header}<main>${body}</main></div><script nonce="${nonce}">${shellScript}</script></body></html>`);
  return false;
}

function accessIdentity(claims: JWTPayload): AccessIdentity {
  if (typeof claims.tid !== 'string' || !uuid.test(claims.tid)
    || typeof claims.oid !== 'string' || !uuid.test(claims.oid)) {
    throw new Error('Missing immutable Microsoft identity.');
  }
  return { tenantId: claims.tid.toLowerCase(), userId: claims.oid.toLowerCase() };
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
  const accessRequests = config.accessRequests ? dependencies.accessRequests : undefined;
  if (config.accessRequests && !accessRequests) {
    throw new Error('Enabled access requests require persistent request storage.');
  }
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
  const accessName = `${prefix}access`;
  const now = dependencies.now ?? Date.now;
  const signingKey = dependencies.signingKey
    ?? createRemoteJWKSet(new URL(`${authority}/discovery/v2.0/keys`), {
      timeoutDuration: 5000,
    });
  const requesterKeys = accessRequests && !dependencies.requesterJwks
    ? createRemoteJWKSet(new URL('https://login.microsoftonline.com/common/discovery/v2.0/keys'), {
      timeoutDuration: 5000,
    }) : undefined;
  // MSAL Node adds offline_access to both legs without a public scope-default override.
  // This identity-only transport never caches tokens or requests refresh/UserInfo access.
  const oidc: NonNullable<EntraAuthDependencies['oidc']> = dependencies.oidc ?? {
    authorizationUrl: async (request) => {
      const url = new URL(`${request.authority}/oauth2/v2.0/authorize`);
      url.search = new URLSearchParams({
        client_id: clientId, response_type: 'code', redirect_uri: request.redirectUri,
        scope: request.scopes.join(' '), response_mode: request.responseMode,
        state: request.state, nonce: request.nonce,
        code_challenge: request.codeChallenge, code_challenge_method: request.codeChallengeMethod,
        prompt: request.prompt,
      }).toString();
      return url.href;
    },
    redeem: async (request) => {
      const response = await fetch(`${request.authority}/oauth2/v2.0/token`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId, client_secret: config.clientSecret,
          grant_type: 'authorization_code', code: request.code,
          redirect_uri: request.redirectUri, code_verifier: request.codeVerifier,
          scope: request.scopes.join(' '),
        }),
      });
      if (!response.ok) throw new Error('Microsoft token request failed.');
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || 'error' in result
        || !('id_token' in result) || typeof result.id_token !== 'string' || !result.id_token.trim()) {
        throw new Error('Invalid Microsoft token response.');
      }
      return { idToken: result.id_token };
    },
  };
  const crypto = new CryptoProvider();
  const seconds = () => Math.floor(now() / 1000);
  const cookie = (name: string, value: string, maxAge: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const clearLogin = () => cookie(loginName, '', 0);
  const clearSession = () => cookie(sessionName, '', 0);
  const clearAccess = () => cookie(accessName, '', 0);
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
  const verifyRequesterToken = async (token: string): Promise<JWTPayload> => {
    const identity = accessIdentity(decodeJwt(token));
    const expectedIssuer = `https://login.microsoftonline.com/${identity.tenantId}/v2.0`;
    const { payload } = await jwtVerify(token, async (header, jws) => {
      // The remote resolver supplies bounded caching/rollover. Filter its cached
      // keys by Microsoft's issuer extension before the actual verification.
      if (requesterKeys) await requesterKeys(header, jws);
      const jwks = dependencies.requesterJwks ?? requesterKeys?.jwks();
      if (!jwks) throw new Error('Microsoft signing keys unavailable.');
      return createLocalJWKSet({
        keys: jwks.keys.filter((key) => 'issuer' in key && (key.issuer === expectedIssuer
          || key.issuer === 'https://login.microsoftonline.com/{tenantid}/v2.0')),
      })(header, jws);
    }, {
      issuer: expectedIssuer, audience: clientId, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'tid', 'oid'],
      currentDate: new Date(now()),
    });
    if (payload.ver !== '2.0' || payload.idtyp === 'app') throw new Error('Invalid Microsoft user token.');
    return payload;
  };
  const ownerConfig = config.accessRequests;
  const isOwner = (claims: JWTPayload) => ownerConfig !== undefined
    && typeof claims.tid === 'string' && typeof claims.oid === 'string'
    && ((claims.tid === tenantId && claims.oid.toLowerCase() === ownerConfig.ownerUserId.toLowerCase())
      || (ownerConfig.browserIdentity !== undefined
        && claims.tid === ownerConfig.browserIdentity.tenantId.toLowerCase()
        && claims.oid.toLowerCase() === ownerConfig.browserIdentity.userId.toLowerCase()));
  const readBrowserIdentity = async (jar: Map<string, string>): Promise<JWTPayload> => {
    const claims = jar.has(accessName)
      ? await unseal('access', jar.get(accessName)!)
      : await unseal('session', jar.get(sessionName) ?? '');
    accessIdentity(claims);
    return claims;
  };
  const browserAccess = async (claims: JWTPayload): Promise<{ status: AccessStatus | null; role: AccessRole | null }> => {
    if (isOwner(claims)) return { status: 'approved', role: 'admin' };
    const request = await accessRequests?.get(accessIdentity(claims));
    if (request) return { status: request.status, role: request.status === 'approved' ? request.role : null };
    return approvedUser(claims) ? { status: 'approved', role: 'admin' } : { status: null, role: null };
  };
  const browserStatus = async (claims: JWTPayload) => (await browserAccess(claims)).status;
  const displayIdentity = async (claims: JWTPayload) => {
    const ownProfile = accessRequests ? await accessRequests.get(accessIdentity(claims)) : null;
    const label = (value: unknown) => typeof value === 'string' && value.trim()
      && value.trim() !== 'Microsoft account' ? value.trim().slice(0, 320) : null;
    const displayName = label(ownProfile?.username) ?? label(ownProfile?.displayName)
      ?? label(claims.displayName) ?? label(claims.preferred_username) ?? label(claims.name);
    return { displayName: displayName ?? 'Microsoft account', requiresFreshSignIn: displayName === null };
  };
  const navigationIdentity = async (claims: JWTPayload, approved: boolean, canReviewAccess: boolean) => ({
    ...await displayIdentity(claims), approved, canReviewAccess,
  });
  const writableRequests = new WeakSet<IncomingMessage>();
  const welcome = (res: ServerResponse, identity?: NavigationIdentity) => accessPage(res, 200, `
    <h2>Welcome to Sunset Chess</h2><p>Sign in with your school, work, or personal Microsoft account.</p>
    <a class="primary-action" href="/auth/login">Sign in with Microsoft</a>`, identity);
  const sameOrigin = (req: IncomingMessage) => req.headers.origin === publicOrigin
    && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');

  // One bounded, process-wide token bucket; no unbounded attacker-keyed IP map.
  let loginBudget = 30;
  let budgetUpdated = now();
  const startLogin = async (
    res: ServerResponse, intent: 'legacy' | 'request' | 'signin' = 'legacy',
  ): Promise<false> => {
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
    const selectedAuthority = intent === 'legacy' ? authority : 'https://login.microsoftonline.com/common';
    try {
      const location = await oidc.authorizationUrl({
        authority: selectedAuthority,
        redirectUri, scopes: oidcScopes, responseMode: 'query',
        state, nonce, codeChallenge: pkce.challenge, codeChallengeMethod: 'S256',
        prompt: 'select_account',
      });
      res.setHeader('set-cookie', cookie(loginName, await seal('login', {
        state, nonce, verifier: pkce.verifier, intent, authority: selectedAuthority,
      }, seconds() + LOGIN_SECONDS), LOGIN_SECONDS));
      return redirect(res, location);
    } catch {
      return json(res, 503, { error: 'Microsoft sign-in is temporarily unavailable.' });
    }
  };

  return {
    publicOrigin,
    canWrite: (req) => writableRequests.has(req),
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
        return startLogin(res, accessRequests ? 'signin' : 'legacy');
      }
      if (accessRequests && ['/auth/legacy-login', '/auth/sign-in', '/auth/welcome'].includes(url.pathname)) {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        if (url.pathname === '/auth/welcome') {
          let identityClaims: JWTPayload;
          try {
            identityClaims = await readBrowserIdentity(jar);
          } catch {
            return welcome(res);
          }
          const access = await browserAccess(identityClaims);
          return welcome(res, await navigationIdentity(identityClaims,
            access.status === 'approved', access.status === 'approved' && access.role === 'admin'));
        }
        return startLogin(res, url.pathname === '/auth/legacy-login' ? 'legacy' : 'signin');
      }
      if (accessRequests && url.pathname === '/auth/request-access') {
        if (req.method === 'GET') return redirect(res, '/auth/access-status');
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST to request access.' });
        if (!sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
        let identityClaims: JWTPayload;
        try {
          identityClaims = await readBrowserIdentity(jar);
        } catch {
          return accessPage(res, 401, '<h2>Sign-in required</h2><p>Sign in before requesting access.</p><a href="/auth/login">Sign in with Microsoft</a>');
        }
        if (await browserStatus(identityClaims) === null) {
          const displayName = typeof identityClaims.displayName === 'string' && identityClaims.displayName.trim()
            ? identityClaims.displayName.trim().slice(0, 120) : 'Microsoft account';
          await accessRequests.request(accessIdentity(identityClaims), displayName);
        }
        return redirect(res, '/auth/access-status', 303);
      }
      if (url.pathname === '/auth/callback') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        res.setHeader('set-cookie', [clearLogin()]);
        let claims: JWTPayload;
        let intent: 'legacy' | 'request' | 'signin';
        try {
          const transaction = await unseal('login', jar.get(loginName) ?? '');
          const transactionIntent = transaction.intent ?? 'legacy';
          if ((transactionIntent !== 'legacy' && transactionIntent !== 'request' && transactionIntent !== 'signin')
            || (transactionIntent !== 'legacy' && !accessRequests)) {
            throw new Error('Invalid sign-in intent.');
          }
          intent = transactionIntent;
          const selectedAuthority = intent === 'legacy' ? authority : 'https://login.microsoftonline.com/common';
          if (transaction.authority !== selectedAuthority
            && !(intent === 'legacy' && transaction.intent === undefined && transaction.authority === undefined)) {
            throw new Error('Invalid transaction authority.');
          }
          const code = url.searchParams.get('code');
          if (url.searchParams.has('error') || !code || code.length > 8192
            || url.searchParams.getAll('code').length !== 1
            || url.searchParams.getAll('state').length !== 1
            || !equal(transaction.state, url.searchParams.get('state'))
            || typeof transaction.verifier !== 'string') {
            throw new Error('Invalid authorization response.');
          }
          const result = await oidc.redeem({
            authority: selectedAuthority,
            code, codeVerifier: transaction.verifier, redirectUri, scopes: oidcScopes,
          });
          claims = intent === 'legacy'
            ? await verifyEntraToken(result.idToken) : await verifyRequesterToken(result.idToken);
          if (!equal(claims.nonce, transaction.nonce)) throw new Error('Invalid nonce.');
        } catch {
          return accessRequests
            ? accessPage(res, 401, '<h2>Sign-in could not be completed</h2><p>Sign-in failed or expired. No access request was submitted. Your organization may require administrator consent.</p><a href="/auth/welcome">Try signing in again</a>')
            : page(res, 401, 'Sign-in failed or expired, or this account is not approved. Please try again.');
        }
        const displayName = typeof claims.name === 'string' && claims.name.trim()
          ? claims.name.trim().slice(0, 120) : 'Microsoft account';
        const label = (value: unknown) => typeof value === 'string' && value.trim()
          ? value.trim().slice(0, 320) : null;
        const profile: AccessProfile = {
          username: label(claims.preferred_username),
          email: label(claims.email),
        };
        let status = accessRequests ? await browserStatus(claims) : 'approved';
        if (accessRequests && status === null) {
          status = (await accessRequests.request(accessIdentity(claims), displayName, profile)).status;
        } else if (accessRequests) {
          await accessRequests.refreshProfile(accessIdentity(claims), displayName, profile);
        }
        const expires = Math.min(seconds() + SESSION_SECONDS, claims.exp!);
        const purpose = status === 'approved' ? 'session' : 'access';
        res.setHeader('set-cookie', [
          clearLogin(),
          ...(accessRequests ? [purpose === 'session' ? clearAccess() : clearSession()] : []),
          cookie(purpose === 'session' ? sessionName : accessName,
            await seal(purpose, {
              oid: claims.oid, tid: claims.tid,
              ...(profile.username || label(claims.name) ? { displayName: profile.username ?? label(claims.name) } : {}),
              signInAuthority: intent === 'legacy' ? 'tenant' : 'common',
              authenticatedAt: seconds(),
            }, expires), expires - seconds()),
        ]);
        return redirect(res, status === 'approved' ? '/' : '/auth/access-status');
      }
      if (url.pathname === '/auth/logout') {
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST to sign out.' });
        if (!sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
        res.setHeader('set-cookie', [clearSession(), clearLogin(), ...(accessRequests ? [clearAccess()] : [])]);
        res.writeHead(303, { location: '/auth/signed-out' });
        res.end();
        return false;
      }
      if (url.pathname === '/auth/signed-out') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        if (accessRequests) return accessPage(res, 200, '<p>You are signed out of Sunset Chess.</p><a href="/auth/welcome">Back to sign-in</a>');
        return page(res, 200, 'You are signed out of Sunset Chess. Microsoft may still remember your account.');
      }
      if (accessRequests && url.pathname === '/auth/access-status') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        const wantsJson = url.searchParams.get('format') === 'json'
          || req.headers.accept?.includes('application/json');
        let identityClaims: JWTPayload;
        try {
          identityClaims = await readBrowserIdentity(jar);
        } catch {
          if (wantsJson) return json(res, 401, {
            error: 'Sign-in required. No verified Microsoft session is available.',
            code: 'authentication_required',
          });
          return accessPage(res, 401, '<h2>Sign-in expired</h2><p>Sign in again to check your access.</p><a href="/auth/login">Sign in with Microsoft</a>');
        }
        const status = await browserStatus(identityClaims);
        if (wantsJson) return json(res, 200, {
          authenticated: true,
          identity: accessIdentity(identityClaims),
          approved: status === 'approved',
          accessStatus: status ?? 'not_requested',
          owner: isOwner(identityClaims),
          signInAuthority: identityClaims.signInAuthority === 'common' || identityClaims.signInAuthority === 'tenant'
            ? identityClaims.signInAuthority : null,
          authenticatedAt: typeof identityClaims.authenticatedAt === 'number'
            ? identityClaims.authenticatedAt * 1000 : null,
          expiresAt: identityClaims.exp! * 1000,
        });
        if (status === 'approved') {
          const expires = Math.min(seconds() + SESSION_SECONDS, identityClaims.exp!);
          res.setHeader('set-cookie', [
            clearAccess(),
            cookie(sessionName, await seal('session', {
              tid: identityClaims.tid, oid: identityClaims.oid,
              displayName: identityClaims.displayName,
              signInAuthority: identityClaims.signInAuthority,
              authenticatedAt: identityClaims.authenticatedAt,
            }, expires), expires - seconds()),
          ]);
          return redirect(res, '/');
        }
        const message = status === 'pending'
          ? '<h2>Check back soon</h2><p>An access request has been submitted for administrator review. Check back soon.</p>'
          : status === 'denied' ? '<h2>Access request denied</h2><p>The owner has not granted access.</p>'
            : status === 'revoked' ? '<h2>Access revoked</h2><p>The owner has removed your access.</p>'
              : '<h2>Access not approved</h2><p>No access request has been submitted. Sign in with Microsoft again to submit one automatically.</p><a href="/auth/login">Sign in with Microsoft</a>';
        return accessPage(res, status === 'denied' || status === 'revoked' ? 403 : 200,
          `${message}<nav><a href="/auth/access-status">Check access status</a></nav><nav><a href="/auth/login">Sign in with another account</a></nav>`,
          await navigationIdentity(identityClaims, false, false));
      }
      if (accessRequests && (url.pathname === '/auth/access-requests'
        || url.pathname.startsWith('/auth/access-requests/'))) {
        let ownerClaims: JWTPayload;
        try {
          ownerClaims = await unseal('session', jar.get(sessionName) ?? '');
        } catch {
          return page(res, 401, 'Administrator sign-in is required.');
        }
        const reviewerAccess = await browserAccess(ownerClaims);
        if (reviewerAccess.status !== 'approved' || reviewerAccess.role !== 'admin') {
          return json(res, 403, { error: 'Only administrators may review access.' });
        }
        if (url.pathname === '/auth/access-requests') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
          const rawPage = url.searchParams.get('page') ?? '0';
          if (!/^\d{1,6}$/.test(rawPage)) return json(res, 400, { error: 'Invalid review page.' });
          const pageNumber = Number(rawPage);
          const requests = await accessRequests.list(pageNumber * 50);
          const rows = requests.map((request) => {
            const base = `/auth/access-requests/${request.tenantId}/${request.userId}`;
            const configuredOwner = isOwner({ tid: request.tenantId, oid: request.userId });
            const approved = configuredOwner || request.status === 'approved';
            const role = configuredOwner ? 'admin' : request.role;
            const account = escapeHtml(request.username ?? request.displayName);
            const actionForm = (action: string, text: string) =>
              `<form method="post" action="${base}/${action}"><button type="submit">${text}</button></form>`;
            const actions = configuredOwner ? 'Configured owner' : approved
              ? `<details><summary aria-label="Edit role for ${account}"><span aria-hidden="true">&#9881;</span></summary>
                ${actionForm(`role/${role === 'admin' ? 'user' : 'admin'}`, role === 'admin' ? 'Change to User' : 'Change to Admin')}
                ${actionForm('revoke', 'Revoke access')}</details>`
              : actionForm('approve', 'Approve') + (request.status === 'denied' ? '' : actionForm('deny', 'Deny'));
            const status = configuredOwner ? 'Approved' : request.status[0].toUpperCase() + request.status.slice(1);
            return `<tr><td>${account}</td><td>${request.email ? escapeHtml(request.email) : 'Not provided'}</td>
              <td>${status}</td><td>${approved ? role === 'admin' ? 'Admin' : 'User' : '&mdash;'}</td><td>${actions}</td></tr>`;
          }).join('');
          return accessPage(res, 200, `<h2>Review access requests</h2><a href="/">Back to club</a>
            <div class="table-wrap"><table><caption>Microsoft account access</caption>
            <thead><tr><th scope="col">Username</th><th scope="col">Email</th><th scope="col">Status</th><th scope="col">Role</th><th scope="col">Actions</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="5">No access requests on this page.</td></tr>'}</tbody></table></div>
            ${pageNumber ? `<nav><a href="?page=${pageNumber - 1}">Previous</a></nav>` : ''}
            ${requests.length === 50 ? `<nav><a href="?page=${pageNumber + 1}">Next</a></nav>` : ''}`,
            await navigationIdentity(ownerClaims, true, true));
        }
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST to review access.' });
        if (!sameOrigin(req)) return json(res, 403, { error: 'Same-origin request required.' });
        const match = url.pathname.match(/^\/auth\/access-requests\/([^/]+)\/([^/]+)\/(approve|deny|revoke|role\/(user|admin))$/);
        if (!match || !uuid.test(match[1]) || !uuid.test(match[2])) {
          return json(res, 400, { error: 'Invalid access review.' });
        }
        const identity = { tenantId: match[1].toLowerCase(), userId: match[2].toLowerCase() };
        if (isOwner({ tid: identity.tenantId, oid: identity.userId })) {
          return json(res, 403, { error: 'Configured owner access cannot be changed here.' });
        }
        const decision = match[3] === 'approve' ? 'approved' : match[3] === 'deny' ? 'denied' : 'revoked';
        try {
          if (match[4] === 'user' || match[4] === 'admin') {
            await accessRequests.setRole(identity, match[4], accessIdentity(ownerClaims));
          } else {
            await accessRequests.review(identity, decision, accessIdentity(ownerClaims));
          }
        } catch (error) {
          if (error instanceof NotFoundError || error instanceof ConflictError) {
            return json(res, error instanceof NotFoundError ? 404 : 409, { error: error.message });
          }
          throw error;
        }
        return redirect(res, '/auth/access-requests');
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
          if (!accessRequests && !approvedUser(claims)) throw new Error('Unapproved session.');
          if (accessRequests) accessIdentity(claims);
        }
      } catch {
        const browserNavigation = req.method === 'GET'
          && req.headers.accept?.includes('text/html')
          && !url.pathname.startsWith('/api/')
          && !url.pathname.startsWith('/auth/')
          && url.pathname !== '/mcp'
          && !url.pathname.startsWith('/.well-known/');
        if (browserNavigation) {
          if (accessRequests) return jar.has(accessName)
            ? redirect(res, '/auth/access-status') : welcome(res);
          return redirect(res, '/auth/login');
        }
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, {
          error: 'Sign-in required. Your session may have expired.',
          code: 'authentication_required', loginUrl: '/auth/login',
        });
      }
      let role: AccessRole = 'admin';
      if (!isBearer && accessRequests) {
        const currentAccess = await browserAccess(claims);
        const { status } = currentAccess;
        if (status !== 'approved') {
          if (req.method === 'GET' && req.headers.accept?.includes('text/html')
            && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/.well-known/')
            && url.pathname !== '/mcp') return redirect(res, '/auth/access-status');
          return json(res, 403, {
            error: status === 'pending' ? 'Your access request is awaiting approval.'
              : status === 'revoked' ? 'Your access has been revoked.'
                : status === 'denied' ? 'Your access request was denied.' : 'Access has not been requested.',
            code: `access_${status ?? 'not_requested'}`,
          });
        }
        role = currentAccess.role!;
      }
      if (!isBearer && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')
        && !sameOrigin(req)) {
        return json(res, 403, { error: 'Same-origin request required.' });
      }
      if (url.pathname === '/auth/session') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
        return json(res, 200, {
          authenticated: true, userId: claims.oid, expiresAt: claims.exp! * 1000,
          role, canWrite: role === 'admin',
          canReviewAccess: !isBearer && !!accessRequests && role === 'admin',
          ...await displayIdentity(claims),
          ...(!isBearer && accessRequests && role === 'admin' ? { accessRequestsUrl: '/auth/access-requests' } : {}),
        });
      }
      if (url.pathname.startsWith('/auth/')) return json(res, 404, { error: 'Not found.' });
      if (role === 'admin') writableRequests.add(req);
      return true;
    },
  };
}
