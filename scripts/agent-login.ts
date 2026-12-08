import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PublicClientApplication,
  type AuthenticationResult,
  type AuthorizeResponse,
  type ILoopbackClient,
  type InteractiveRequest,
} from '@azure/msal-node';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** MSAL owns PKCE/exchange; this bounded listener additionally binds state to this invocation. */
export class SupervisedLoopback implements ILoopbackClient {
  private server?: Server;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly state: string, private readonly timeoutMs = 300_000) {}

  getRedirectUri(): string {
    if (!this.server?.listening) throw new Error('Loopback listener is not ready.');
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  listenForAuthCode(): Promise<AuthorizeResponse> {
    if (this.server) throw new Error('Sign-in already started.');
    return new Promise((resolveResponse, reject) => {
      let completed = false;
      this.server = createServer((req, res) => {
        res.setHeader('cache-control', 'no-store');
        res.setHeader('referrer-policy', 'no-referrer');
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        if (req.method !== 'GET' || req.headers.host !== new URL(this.getRedirectUri()).host
          || (req.url?.length ?? 0) > 16_384) {
          res.writeHead(400).end('Invalid sign-in callback.');
          return;
        }
        let url: URL;
        try {
          url = new URL(req.url ?? '/', this.getRedirectUri());
        } catch {
          res.writeHead(400).end('Invalid sign-in callback.');
          return;
        }
        if (url.pathname === '/complete') {
          res.end('Microsoft response received. You can return to your supervised command.');
          return;
        }
        const state = url.searchParams.get('state') ?? '';
        const a = Buffer.from(this.state);
        const b = Buffer.from(state);
        if (completed || url.pathname !== '/' || a.length !== b.length || !timingSafeEqual(a, b)
          || url.searchParams.getAll('state').length !== 1) {
          res.writeHead(400).end('Invalid sign-in callback.');
          return;
        }
        if (url.searchParams.has('error')) {
          completed = true;
          res.writeHead(400).end('Microsoft sign-in was not completed.');
          reject(new Error('Microsoft sign-in was not completed.'));
          return;
        }
        const code = url.searchParams.get('code');
        if (!code || url.searchParams.getAll('code').length !== 1) {
          res.writeHead(400).end('Invalid sign-in callback.');
          return;
        }
        completed = true;
        // Remove the standard OAuth code callback from the browser's visible location.
        res.writeHead(303, { location: '/complete' }).end();
        resolveResponse({ code, state });
      });
      this.server.once('error', () => reject(new Error('Unable to start loopback sign-in.')));
      this.server.listen(0, '127.0.0.1');
      this.timer = setTimeout(() => {
        this.closeServer();
        reject(new Error('Supervised sign-in timed out.'));
      }, this.timeoutMs);
    });
  }

  closeServer(): void {
    clearTimeout(this.timer);
    this.server?.close();
    this.server?.closeAllConnections();
  }
}

interface LoginDependencies {
  acquire?: (request: InteractiveRequest) => Promise<
    Pick<AuthenticationResult, 'accessToken' | 'idTokenClaims' | 'tenantId'>
  >;
  openBrowser?: (url: string) => Promise<void>;
  run?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
}

async function openBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open'
    : process.platform === 'linux' ? 'xdg-open' : undefined;
  if (!command) throw new Error('This helper currently supports macOS and Linux browsers.');
  await new Promise<void>((resolveOpen, reject) => {
    execFile(command, [url], (error) => error ? reject(error) : resolveOpen());
  });
}

/**
 * Usage: npx tsx scripts/agent-login.ts -- <command> [args...]
 * The short-lived delegated token is only passed as SUNSET_CHESS_ACCESS_TOKEN to
 * the supervised child. No refresh token, token file or stdout token is produced.
 */
export async function runAgentLogin(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  dependencies: LoginDependencies = {},
): Promise<number> {
  const [separator, command, ...commandArgs] = args;
  if (separator !== '--' || !command) throw new Error('Usage: agent-login.ts -- <command> [args...]');
  const tenantId = env.ENTRA_TENANT_ID;
  const apiClientId = env.ENTRA_CLIENT_ID;
  const cliClientId = env.ENTRA_CLI_CLIENT_ID;
  if (![tenantId, apiClientId, cliClientId].every((id) => typeof id === 'string' && uuid.test(id))) {
    throw new Error('Set ENTRA_TENANT_ID, ENTRA_CLIENT_ID and ENTRA_CLI_CLIENT_ID to explicit UUIDs.');
  }
  const nonce = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const loopbackClient = new SupervisedLoopback(state);
  const acquire = dependencies.acquire ?? ((request: InteractiveRequest) =>
    new PublicClientApplication({
      auth: {
        clientId: cliClientId!,
        authority: `https://login.microsoftonline.com/${tenantId}`,
      },
      system: { loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => undefined } },
    }).acquireTokenInteractive(request));
  let accessToken: string;
  try {
    const result = await acquire({
      scopes: [`api://${apiClientId}/access_as_user`],
      prompt: 'select_account', nonce, state, loopbackClient,
      openBrowser: dependencies.openBrowser ?? openBrowser,
    });
    if (!result.accessToken || result.tenantId !== tenantId
      || (result.idTokenClaims as { nonce?: unknown }).nonce !== nonce) {
      throw new Error('Unexpected Microsoft sign-in response.');
    }
    accessToken = result.accessToken;
  } finally {
    loopbackClient.closeServer();
  }
  const run = dependencies.run ?? ((executable, argv, childEnv) => new Promise<number>((resolveRun, reject) => {
    // No shell interpolation and no token in process arguments.
    const child = spawn(executable, argv, { stdio: 'inherit', env: childEnv, shell: false });
    child.once('error', reject);
    child.once('exit', (code) => resolveRun(code ?? 1));
  }));
  return run(command, commandArgs, { ...env, SUNSET_CHESS_ACCESS_TOKEN: accessToken });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAgentLogin(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    () => {
      // Provider exceptions can contain codes, URLs or sensitive claims. Never print them.
      console.error('Microsoft sign-in or supervised command failed. Check configuration and retry.');
      process.exitCode = 1;
    },
  );
}
