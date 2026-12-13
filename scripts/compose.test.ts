// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readEntraAuthConfig } from '../server/auth.js';

const required = {
  POSTGRES_PASSWORD: 'synthetic-development-password',
  SUNSET_CHESS_PUBLIC_ORIGIN: 'http://localhost:4180',
  ENTRA_TENANT_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ENTRA_CLIENT_ID: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  ENTRA_CLIENT_SECRET: 'synthetic-client-secret',
  SUNSET_CHESS_SESSION_SECRET: 's'.repeat(43),
  ENTRA_ALLOWED_USER_IDS: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
};
const optional = {
  ENTRA_ACCESS_REQUESTS_ENABLED: 'true',
  ENTRA_OWNER_USER_ID: required.ENTRA_ALLOWED_USER_IDS,
  ENTRA_OWNER_BROWSER_TENANT_ID: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  ENTRA_OWNER_BROWSER_USER_ID: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
};

function composeEnvironment(options: Record<string, string>, fromFile = false) {
  const directory = mkdtempSync(join(tmpdir(), 'sunset-compose-test-'));
  const envFile = join(directory, 'synthetic.env');
  writeFileSync(envFile, fromFile
    ? Object.entries(options).map(([key, value]) => `${key}=${value}`).join('\n') : '', { mode: 0o600 });
  // Never load the worktree's private .env or inherit real Entra settings.
  const env = {
    PATH: process.env.PATH, HOME: directory, ...required, ...(fromFile ? {} : options),
  };
  try {
    const config = JSON.parse(execFileSync('docker', [
      'compose', '--file', 'compose.yaml', '--env-file', envFile, 'config', '--format', 'json',
    ], { env, encoding: 'utf8' })) as { services: Record<string, { environment: Record<string, string | null> }> };
    return config.services['sunset-chess'].environment;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function containerEnvironment(config: Record<string, string | null>): NodeJS.ProcessEnv {
  // Compose represents unresolved passthrough keys as null and omits them in the container.
  return Object.fromEntries(Object.entries(config).filter((entry): entry is [string, string] => entry[1] !== null));
}

describe('development Compose authentication options', () => {
  it('keeps genuinely unset options absent and retains default allowlist mode', () => {
    const env = composeEnvironment({});
    for (const key of Object.keys(optional)) expect(env[key]).toBeNull();
    expect(readEntraAuthConfig(containerEnvironment(env)).accessRequests).toBeUndefined();
    expect(readEntraAuthConfig(containerEnvironment(composeEnvironment({ ENTRA_ACCESS_REQUESTS_ENABLED: 'false' }))).accessRequests)
      .toBeUndefined();
  });

  it.each([false, true])('forwards all four explicit options (env file: %s) without changing identity validation', (fromFile) => {
    const env = composeEnvironment(optional, fromFile);
    expect(env).toMatchObject(optional);
    expect(readEntraAuthConfig(containerEnvironment(env)).accessRequests).toEqual({
      ownerUserId: optional.ENTRA_OWNER_USER_ID,
      browserIdentity: {
        tenantId: optional.ENTRA_OWNER_BROWSER_TENANT_ID,
        userId: optional.ENTRA_OWNER_BROWSER_USER_ID,
      },
    });
  });
});
