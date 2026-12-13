// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CommandFailure, infrastructurePlan, instanceBody, readBackupConfig, resourceIds, type Command,
} from './managed-backup.js';
import {
  archiveRestoreList, localConnection, localEnvPath, privatePath, refreshLocal, switchEnvText,
  validateLocalEnv, verifyBlobName, type RefreshOptions,
} from './refresh-local.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const tables = [
  'PlayerResource', 'ClubSessionResource', 'GameResource', 'RatingEventResource',
  'PairingCohortResource', 'CheckInResource', 'ongoing_game_seats', 'sqlite_imports',
  'postgres_migrations', 'access_requests',
];
const toc = [
  ';     dbname: sunset_chess',
  ';     Dumped from database version: 16.11',
  ';     Dumped by pg_dump version: 16.11',
  '100; 2615 2200 SCHEMA - sunset cloud_owner',
  ...tables.flatMap((name, index) => [
    `${index * 2 + 1}; 1259 100 TABLE sunset ${name} cloud_owner`,
    `${index * 2 + 2}; 0 100 TABLE DATA sunset ${name} cloud_owner`,
  ]),
].join('\n');

function fixture(failure?: string, worktreeEnv = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sunset-managed-refresh-test-')));
  directories.push(home);
  const tree = worktreeEnv ? join(home, 'Documents', 'worktree') : join(home, 'worktree');
  mkdirSync(tree, { recursive: true });
  const config = readBackupConfig();
  const ids = resourceIds(config);
  const pointName = '11111111-1111-4111-8111-111111111111';
  const jobName = '22222222-2222-4222-8222-222222222222';
  const rawEnv = [
    'DATABASE_URL=postgresql://sunset_dev:synthetic-old-password@127.0.0.1:55432/sunset_dev',
    'TEST_DATABASE_URL=postgresql://sunset_dev:synthetic-test-password@127.0.0.1:55432/postgres',
    'HOST=127.0.0.1', 'PORT=4180', 'SUNSET_CHESS_PUBLIC_ORIGIN=http://localhost:4180',
    'ENTRA_TENANT_ID=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'ENTRA_CLIENT_ID=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'ENTRA_CLIENT_SECRET="synthetic\\nlocal-secret"', 'SUNSET_CHESS_SESSION_SECRET=synthetic-local-session-secret',
    'ENTRA_ALLOWED_USER_IDS=cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'ENTRA_OWNER_USER_ID=cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'ENTRA_ACCESS_REQUESTS_ENABLED=true',
    'ENTRA_OWNER_BROWSER_TENANT_ID=dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'ENTRA_OWNER_BROWSER_USER_ID=eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    '# unrelated setting and comment must survive',
    'UNRELATED_SETTING="synthetic multiline\nvalue"',
    '',
  ].join('\n');
  const envPath = worktreeEnv ? join(tree, '.env') : join(home, 'app.env');
  writeFileSync(envPath, rawEnv, { mode: 0o600 });
  const options: RefreshOptions = {
    latest: true, confirmSource: ids.server, maxSnapshotAgeHours: 24,
    localEnv: envPath, port: 55433,
  };
  const approval = {
    tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    user_id: failure === 'all-access-states' ? '00000000-0000-0000-8000-000000000001' : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    display_name: 'Synthetic local approved user', status: 'approved', requested_at: '2026-12-01T00:00:00Z',
    reviewed_at: '2026-12-01T01:00:00Z', reviewer_tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    reviewer_user_id: failure === 'all-access-states' ? '00000000-0000-0000-8000-000000000001' : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    role: 'admin', username: null, email: null,
  };
  const localAccess = failure === 'all-access-states' ? [
    approval,
    { ...approval, user_id: '00000000-0000-0000-8000-000000000002', status: 'pending',
      reviewed_at: null, reviewer_tenant_id: null, reviewer_user_id: null, role: 'user' },
    { ...approval, user_id: '00000000-0000-0000-8000-000000000003', status: 'denied', role: 'user' },
    { ...approval, user_id: '00000000-0000-0000-8000-000000000004', status: 'revoked', role: 'user' },
  ] : [approval];
  const calls: { file: string; args: string[]; input?: string; env?: NodeJS.ProcessEnv }[] = [];
  const counts = Object.fromEntries(tables.slice(0, -2).map((table) => [table, 2]));
  const bytes = Buffer.from(failure === 'plain-sql' ? 'CREATE TABLE malicious;' : 'PGDMP synthetic fixture bytes');
  const jobs = [{
    id: `${ids.vault}/backupJobs/${jobName}`,
    properties: {
      status: failure === 'provider' ? 'Failed' : 'Completed', operationCategory: 'Restore',
      errorDetails: failure === 'provider' ? [{ code: 'RestoreFrequencyLimit' }] : null,
      dataSourceId: ids.server, backupInstanceId: ids.instance,
      startTime: '2026-12-14T04:30:00.1123614Z', endTime: '2026-12-14T04:45:00.0844497Z',
      extendedInfo: {
        recoveryDestination: ids.containerUrl, sourceRecoverPoint: { recoveryPointID: pointName },
        warningDetails: failure === 'warning' ? [{}] : null,
      },
    },
  }];
  const blob = {
    name: '33333333-3333-4333-8333-333333333333_database_sunset_chess.sql',
    properties: {
      blobType: 'BlockBlob', contentLength: bytes.length, etag: '"0x1234"', lastModified: '2026-12-14T04:40:00Z',
    },
  };
  const blobs = [
    blob,
    { ...blob, name: '44444444-4444-4444-8444-444444444444_roles.sql' },
    { ...blob, name: '55555555-5555-4555-8555-555555555555_database_other.sql' },
  ];
  let downloaded: string | undefined;
  let createdContainer = false;
  let ownLabel = '';
  let schemaCreated = false;
  let localApprovalReads = 0;
  const run: Command = (file, args, settings = {}) => {
    calls.push({ file, args, ...settings });
    if (file === 'git') {
      if (args.includes('rev-parse')) return tree;
      if (args.includes('ls-files')) return failure === 'tracked-env' ? args.at(-1)! : '';
      if (args.includes('check-ignore')) return failure === 'unignored-env'
        || (failure === 'unignored-pending' && args.at(-1) !== '.env') ? '' : args.at(-1)!;
      return `worktree ${tree}\n\n`;
    }
    if (args[0] === '--version') return `${file} (PostgreSQL) 16.11`;
    if (file === 'az') {
      if (args[0] === 'account') return JSON.stringify({ id: config.subscriptionId, tenantId: config.tenantId, user: { type: 'user' } });
      if (args[0] === 'rest') {
        expect(args[args.indexOf('--method') + 1]).toBe('get');
        const path = new URL(args[args.indexOf('--url') + 1]).pathname;
        if (path === ids.server) return JSON.stringify({
          id: path, location: 'centralus',
          properties: { version: '16', state: 'Ready', storage: { storageSizeGB: 32, type: 'Premium_LRS' }, replica: { role: 'Primary' } },
        });
        if (path === ids.instance) return JSON.stringify({
          id: path, ...instanceBody(config),
          properties: { ...instanceBody(config).properties, currentProtectionState: 'ProtectionConfigured' },
        });
        if (path === ids.storage) return JSON.stringify({ id: path, ...infrastructurePlan(config)[1].body });
        if (path === ids.container) return JSON.stringify({ id: path, properties: { publicAccess: 'None' } });
        if (path === `${ids.instance}/recoveryPoints`) return JSON.stringify({
          value: [{
            id: `${path}/${pointName}`, name: pointName,
            properties: {
              objectType: 'AzureBackupDiscreteRecoveryPoint', recoveryPointType: 'Full', recoveryPointState: 'Completed',
              recoveryPointTime: failure === 'stale' ? '2026-12-01T04:00:00Z' : '2026-12-14T04:00:00Z',
              expiryTime: null,
            },
          }],
        });
        if (path === `${ids.vault}/backupJobs`) return JSON.stringify({ value: jobs });
        const job = jobs.find((entry) => entry.id === path);
        if (job) return JSON.stringify(job);
        throw new Error('Unexpected mocked ARM read');
      }
      if (args.slice(0, 3).join(' ') === 'storage blob list') return JSON.stringify(
        failure === 'unquoted-list-etag'
          ? blobs.map((entry) => ({ ...entry, properties: {
            ...entry.properties, etag: entry.properties.etag.replaceAll('"', ''),
          } }))
          : blobs,
      );
      if (args.slice(0, 3).join(' ') === 'storage blob show') return JSON.stringify(
        failure === 'changed-blob' ? { ...blob, properties: { ...blob.properties, etag: '"0x5678"' } } : blob,
      );
      if (args.slice(0, 3).join(' ') === 'storage blob download') {
        downloaded = args[args.indexOf('--file') + 1];
        writeFileSync(downloaded, bytes);
        if (failure === 'download') throw new CommandFailure('AuthenticationFailed', 'az');
        return '';
      }
    }
    if (file === 'pg_restore') {
      if (args[0] === '--list') return failure === 'wrong-db' ? toc.replace('dbname: sunset_chess', 'dbname: another_database') : toc;
      if (!schemaCreated) throw new Error('PG16 --schema selection does not create its namespace');
      if (failure === 'restore' || failure === 'cleanup') throw new CommandFailure('CommandError', 'pg_restore');
      return '';
    }
    if (file === 'docker') {
      if (args[0] === 'ps') return createdContainer ? 'a'.repeat(12) : '';
      if (args[0] === 'volume') {
        if (args[1] === 'create') {
          ownLabel = args[args.indexOf('--label') + 1].split('=')[1];
          return args.at(-1)!;
        }
        return args[1] === 'inspect' ? failure === 'ownership' ? 'someone-else' : ownLabel : '';
      }
      if (args[0] === 'run') { createdContainer = true; return 'a'.repeat(64); }
      if (args[0] === 'inspect') {
        if (args.includes('{{ index .Config.Labels "sunset-chess.managed-refresh" }}')) return ownLabel;
        return args.includes('{{.State.Running}}') ? 'true' : 'healthy';
      }
      if (args[0] === 'rm') {
        if (failure === 'cleanup') throw new CommandFailure('CommandError', 'docker');
        createdContainer = false;
        return args.at(-1)!;
      }
    }
    if (file === 'psql') {
      const sql = settings.input ?? '';
      if (sql.includes('CREATE SCHEMA sunset AUTHORIZATION sunset_dev')) schemaCreated = true;
      if (sql.includes('SELECT to_regclass')) return 't';
      if (sql.includes('json_agg(local_approvals)')) {
        if (settings.env?.PGDATABASE === 'sunset_dev') localApprovalReads += 1;
        if (failure === 'concurrent-approval' && localApprovalReads > 1 && settings.env?.PGDATABASE === 'sunset_dev') {
          return JSON.stringify([{ ...approval, role: 'user' }]);
        }
        return JSON.stringify(failure === 'approval' && settings.env?.PGDATABASE === 'sunset_refresh' ? [] : localAccess);
      }
      if (sql.includes('Production access records must not be restored') && failure === 'authority') {
        throw new CommandFailure('CommandError', 'psql');
      }
      if (sql.includes('json_object_agg(name, count)')) return JSON.stringify(counts);
      if (sql.includes('json_build_object')) return JSON.stringify({
        migrations: [1, 2, 3], constraints: 42, invalid: failure === 'constraints' ? 1 : 0, authorityRows: 0,
      });
      return '';
    }
    if (file === process.execPath) {
      if (failure === 'migration') throw new CommandFailure('CommandError', 'node');
      if (failure === 'concurrent-env') writeFileSync(envPath, `${rawEnv}# concurrent operator edit\n`);
      return '';
    }
    throw new Error(`Unexpected mocked tool ${file}`);
  };
  const dependencies = { run, home, now: Date.parse('2026-12-14T05:00:00Z'), checkPort: vi.fn(async () => undefined) };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return { home, tree, config, ids, options, rawEnv, envPath, run, dependencies, calls, jobs, blobs, downloaded: () => downloaded };
}

describe('guarded local managed refresh', () => {
  it('pins a private completed export, fully restores into NEW loopback storage, migrates, preserves local auth/roles and switches only after verification', async () => {
    const f = fixture();
    const result = await refreshLocal(f.config, f.options, f.dependencies);
    const before = parseEnv(f.rawEnv);
    const after = parseEnv(readFileSync(f.envPath, 'utf8'));
    expect(after.PGSCHEMA).toBe('sunset');
    expect(new URL(after.DATABASE_URL ?? '').port).toBe('55433');
    for (const [key, value] of Object.entries(before)) if (key !== 'DATABASE_URL') expect(after[key]).toBe(value);
    expect(readFileSync(join(result.directory, 'previous-app.env'), 'utf8')).toBe(f.rawEnv);
    expect(statSync(result.directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(result.directory, 'sunset_chess.sql')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(result.directory, 'local-postgres.env'))).toBe(false);
    const selection = readFileSync(join(result.directory, 'restore.list'), 'utf8');
    expect(selection).toContain(';20; 0 100 TABLE DATA sunset access_requests');
    const download = f.calls.find((call) => call.args.slice(0, 3).join(' ') === 'storage blob download')!;
    expect(download.args).toEqual(expect.arrayContaining(['--auth-mode', 'login', '--if-match', '"0x1234"', '--validate-content']));
    const container = f.calls.find((call) => call.file === 'docker' && call.args[0] === 'run')!;
    expect(container.args).toEqual(expect.arrayContaining(['127.0.0.1:55433:5432', `type=volume,source=${result.volume},target=/var/lib/postgresql/data`, 'postgres:16']));
    expect(f.calls.some((call) => call.file === 'pg_restore' && call.args.includes('--single-transaction') && call.args.includes('--schema'))).toBe(true);
    const native = f.calls.filter((call) => ['pg_restore', 'psql'].includes(call.file));
    expect(native.every((call) => call.args.every((arg) => !arg.includes('synthetic-old-password') && !arg.includes('postgresql://')))).toBe(true);
    expect(f.calls.filter((call) => call.file === 'psql' && call.input?.includes('INSERT INTO sunset.access_requests')))
      .toHaveLength(1);
    expect(f.calls.find((call) => call.file === process.execPath)?.env?.PGSCHEMA).toBe('sunset');
    expect(f.calls.findIndex((call) => call.file === process.execPath)).toBeLessThan(
      f.calls.findIndex((call) => call.file === 'psql' && Boolean(call.input?.includes('INSERT INTO sunset.access_requests'))),
    );
    expect(f.calls.filter((call) => call.file === 'docker').flatMap((call) => call.args).join(' '))
      .not.toMatch(/55432|4175|4176|development-postgres|volume rm|0\.0\.0\.0/);
    expect(f.calls.filter((call) => call.file === 'az').flatMap((call) => call.args).join(' '))
      .not.toMatch(/--method (put|post)|firewall|account-key|SAS|roles\.sql/);
    expect(readFileSync(join(result.directory, 'verification.json'), 'utf8')).not.toContain('synthetic-old-password');
  });

  it.each(['download', 'plain-sql', 'wrong-db', 'restore', 'migration', 'constraints', 'authority', 'approval', 'ownership'])(
    'fails closed on %s without config change, verified manifest, old-storage mutation, or partial archive retention',
    async (failure) => {
      const f = fixture(failure);
      await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow();
      expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
      const downloaded = f.downloaded();
      expect(downloaded).toBeDefined();
      expect(existsSync(downloaded!)).toBe(false);
      const directory = downloaded!.slice(0, downloaded!.lastIndexOf('/'));
      expect(existsSync(join(directory, 'SHA256SUMS'))).toBe(false);
      expect(f.calls.some((call) => call.file === 'docker' && call.args[0] === 'rm')).toBe(['restore', 'migration', 'constraints', 'authority', 'approval'].includes(failure));
    },
  );

  it.each(['stale', 'provider', 'warning', 'changed-blob'])('refuses %s recovery before download/local provisioning and never substitutes an older point', async (failure) => {
    const f = fixture(failure);
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow();
    expect(f.downloaded()).toBeUndefined();
    expect(f.calls.some((call) => call.file === 'docker')).toBe(false);
    expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
  });

  it('surfaces exact-attempt cleanup failure rather than claiming success or deleting old volumes', async () => {
    const f = fixture('cleanup');
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow(/cleanup failed/);
    expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
    expect(f.calls.find((call) => call.file === 'docker' && call.args[0] === 'rm')?.args)
      .toEqual(['rm', '--force', 'a'.repeat(12)]);
    expect(existsSync(f.downloaded()!)).toBe(false);
  });

  it('preserves a concurrent operator env edit and removes any success-shaped manifest on abort', async () => {
    const f = fixture('concurrent-env');
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow(/concurrent edits/);
    expect(readFileSync(f.envPath, 'utf8')).toBe(`${f.rawEnv}# concurrent operator edit\n`);
    const directory = f.downloaded()!.slice(0, f.downloaded()!.lastIndexOf('/'));
    expect(existsSync(join(directory, 'SHA256SUMS'))).toBe(false);
    expect(existsSync(join(directory, 'verification.json'))).toBe(false);
    expect(f.calls.some((call) => call.file === 'docker' && call.args[0] === 'rm')).toBe(true);
  });

  it('rechecks the old local approval snapshot immediately before switching, rejecting a concurrent demotion', async () => {
    const f = fixture('concurrent-approval', true);
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow(/concurrent approval or demotion/);
    expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
    expect(f.calls.filter((call) => call.file === 'psql' && call.env?.PGDATABASE === 'sunset_dev'
      && call.input?.includes('json_agg(local_approvals)'))).toHaveLength(2);
    expect(f.calls.some((call) => call.file === 'docker' && call.args[0] === 'rm')).toBe(true);
    const pending = f.calls.find((call) => call.file === 'git' && call.args.includes('check-ignore')
      && call.args.at(-1)?.startsWith('.env.managed-refresh-'))?.args.at(-1);
    expect(pending).toBeDefined();
    expect(existsSync(join(f.tree, pending!))).toBe(false);
  });

  it('defaults to the verified ignored/untracked worktree .env under Documents, without weakening archive storage rules', async () => {
    const f = fixture(undefined, true);
    delete f.options.localEnv;
    const result = await refreshLocal(f.config, f.options, f.dependencies);
    expect(parseEnv(readFileSync(f.envPath, 'utf8')).PGSCHEMA).toBe('sunset');
    expect(result.directory.startsWith(join(f.home, '.local', 'share'))).toBe(true);
    expect(f.calls.some((call) => call.file === 'git' && call.args.includes('check-ignore')
      && call.args.at(-1)?.startsWith('.env.managed-refresh-'))).toBe(true);
    expect(() => privatePath(f.envPath, f.home, [f.tree])).toThrow(/outside/);
  });

  it.each(['tracked-env', 'unignored-env', 'unignored-pending'])('refuses %s rather than writing credentials into a tracked/unignored temporary file', async (failure) => {
    const f = fixture(failure, true);
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow(/Git-ignored and untracked/);
    expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
  });

  it('discovers the newest completed latest-point export without GUID arguments and ignores older/companion files', async () => {
    const f = fixture();
    f.jobs.push({
      ...f.jobs[0], id: `${f.ids.vault}/backupJobs/66666666-6666-4666-8666-666666666666`,
      properties: { ...f.jobs[0].properties, startTime: '2026-12-14T04:10:00Z', endTime: '2026-12-14T04:20:00Z' },
    });
    f.blobs.push({
      name: '77777777-7777-4777-8777-777777777777_database_sunset_chess.sql',
      properties: { ...f.blobs[0].properties, lastModified: '2026-12-14T04:15:00Z' },
    });
    await refreshLocal(f.config, f.options, f.dependencies);
    const downloads = f.calls.filter((call) => call.args.slice(0, 3).join(' ') === 'storage blob download');
    expect(downloads).toHaveLength(1);
    expect(downloads[0].args).toEqual(expect.arrayContaining(['--name', f.blobs[0].name]));
  });

  it('accepts unquoted list ETags while pinning the original quoted detail ETag', async () => {
    const f = fixture('unquoted-list-etag');
    await refreshLocal(f.config, f.options, f.dependencies);
    const download = f.calls.find((call) => call.args.slice(0, 3).join(' ') === 'storage blob download');
    expect(download?.args).toEqual(expect.arrayContaining(['--if-match', '"0x1234"']));
  });

  it('preserves personal-account GUIDs and every local access decision', async () => {
    const f = fixture('all-access-states');
    await refreshLocal(f.config, f.options, f.dependencies);
    const insert = f.calls.find((call) => call.file === 'psql'
      && call.input?.includes('json_populate_recordset'));
    expect(insert?.input).toContain('00000000-0000-0000-8000-000000000001');
    for (const status of ['pending', 'approved', 'denied', 'revoked']) {
      expect(insert?.input).toContain(`"status":"${status}"`);
    }
    expect(f.calls.filter((call) => call.file === 'psql'
      && call.input?.includes('json_agg(local_approvals)'))
      .every((call) => !call.input?.includes("WHERE status = 'approved'"))).toBe(true);
  });

  it.each(['ambiguous', 'missing', 'in-progress', 'overlap', 'missing-metadata', 'malformed-etag', 'foreign', 'no-export'])(
    'rejects %s discovery without downloading or switching',
    async (failure) => {
      const f = fixture();
      if (failure === 'ambiguous') f.blobs.push({ ...f.blobs[0], name: '88888888-8888-4888-8888-888888888888_database_sunset_chess.sql' });
      if (failure === 'missing') f.blobs[0].properties.lastModified = '2026-12-14T04:20:00Z';
      if (failure === 'in-progress') f.jobs[0].properties.status = 'InProgress';
      if (failure === 'overlap') f.jobs.push({
        ...f.jobs[0], id: `${f.ids.vault}/backupJobs/99999999-9999-4999-8999-999999999999`,
      });
      if (failure === 'missing-metadata') Reflect.deleteProperty(f.blobs[0].properties, 'etag');
      if (failure === 'malformed-etag') f.blobs[0].properties.etag = '"0x1234';
      if (failure === 'foreign') f.jobs[0].properties.extendedInfo.sourceRecoverPoint.recoveryPointID = 'another-point';
      if (failure === 'no-export') f.jobs.splice(0);
      await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow();
      expect(f.downloaded()).toBeUndefined();
      expect(f.calls.some((call) => call.file === 'docker')).toBe(false);
      expect(readFileSync(f.envPath, 'utf8')).toBe(f.rawEnv);
    },
  );

  it('surfaces a newer failed latest-point export rather than silently reverting to an older completed export', async () => {
    const f = fixture('provider');
    f.jobs.push({
      ...f.jobs[0], id: `${f.ids.vault}/backupJobs/66666666-6666-4666-8666-666666666666`,
      properties: {
        ...f.jobs[0].properties, status: 'Completed', errorDetails: null,
        startTime: '2026-12-14T04:10:00Z', endTime: '2026-12-14T04:20:00Z',
      },
    });
    await expect(refreshLocal(f.config, f.options, f.dependencies)).rejects.toThrow(/RestoreFrequencyLimit/);
    expect(f.downloaded()).toBeUndefined();
  });
});

describe('refresh target, format, and authority guards', () => {
  it.each(['additional-authority', '"additional authority"', '"access_requests"', 'access_requests-extra', 'access_requests.extra', 'access_requests/extra', 'access_requests extra'])(
    'rejects every unsupported TABLE sunset identifier (%s), rather than leaving it in the restore list',
    (name) => {
      expect(() => archiveRestoreList(`${toc}\n999; 1259 100 TABLE sunset ${name} cloud_owner`, readBackupConfig()))
        .toThrow(/identifier|authority/);
    },
  );

  it('retains known tables but excludes production access data', () => {
    const selection = archiveRestoreList(toc, readBackupConfig());
    for (const table of tables) expect(selection).toContain(` TABLE sunset ${table} cloud_owner`);
    expect(selection.split('\n').find((line) => line.includes('TABLE DATA sunset access_requests')))
      .toMatch(/^;/);
  });

  it('rejects protected/exposed/test ports, production audience and nonlocal URLs before any Azure query', async () => {
    const f = fixture();
    await expect(refreshLocal(f.config, { ...f.options, maxSnapshotAgeHours: Number.NaN }, f.dependencies))
      .rejects.toThrow(/explicit positive/);
    expect(f.calls).toHaveLength(0);
    for (const port of [4175, 4176, 4180, 5432, 55432]) {
      await expect(refreshLocal(f.config, { ...f.options, port }, f.dependencies)).rejects.toThrow(/unsafe local/);
    }
    expect(f.calls.every((call) => call.file === 'git')).toBe(true);
    for (const url of [
      'postgresql://u:p@0.0.0.0:55433/sunset_refresh',
      'postgresql://u:p@cloud.example.test:5432/sunset_chess',
      'postgresql://u:p@127.0.0.1:55433/sunset_refresh?options=-csearch_path=evil',
    ]) expect(() => localConnection(url)).toThrow(/loopback/);
    expect(() => validateLocalEnv(f.rawEnv.replace('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', f.config.clientId), f.config, 55433)).toThrow(/unsafe local/);
    expect(() => validateLocalEnv(f.rawEnv.replace(':55432/postgres', ':55433/sunset_refresh'), f.config, 55433)).toThrow(/TEST_DATABASE_URL/);
  });

  it('rejects worktree, public-permission, Documents, and symlink private files before reading them', () => {
    const f = fixture();
    const inside = join(f.tree, 'app.env');
    writeFileSync(inside, f.rawEnv, { mode: 0o600 });
    expect(() => privatePath(inside, f.home, [f.tree])).toThrow(/outside/);
    chmodSync(f.envPath, 0o644);
    expect(() => privatePath(f.envPath, f.home, [f.tree])).toThrow(/mode 600/);
    chmodSync(f.envPath, 0o600);
    const link = join(f.home, 'app-link.env');
    symlinkSync(f.envPath, link);
    expect(() => privatePath(link, f.home, [f.tree])).toThrow(/symlink/);
    expect(() => privatePath(join(f.home, 'Documents', 'app.env'), f.home, [f.tree])).toThrow(/outside/);
    expect(() => localEnvPath(link, f.home, [f.tree], f.run)).toThrow(/symlink/);
  });

  it('refuses other databases, companion scripts, traversal, missing schema, and ambiguous env rewrites', () => {
    const f = fixture();
    for (const blob of [
      '33333333-3333-4333-8333-333333333333_roles.sql', '33333333-3333-4333-8333-333333333333_schema.sql',
      '33333333-3333-4333-8333-333333333333_database_other.sql',
      '../33333333-3333-4333-8333-333333333333_database_sunset_chess.sql',
      'not-a-uuid_database_sunset_chess.sql',
      'https://storage.example.test/sunset_chess.sql?sig=private',
    ]) expect(() => verifyBlobName(f.config, blob)).toThrow(/canonical-uuid/);
    expect(() => archiveRestoreList(toc.replaceAll('TABLE sunset', 'TABLE public'), f.config)).toThrow(/schema/);
    expect(() => archiveRestoreList(`${toc}\n999; 1259 100 TABLE sunset unknown_authority cloud_owner`, f.config)).toThrow(/authority/);
    expect(() => switchEnvText(`${f.rawEnv}\nDATABASE_URL=duplicate`, 'postgresql://u:p@127.0.0.1:55433/sunset_refresh')).toThrow(/unique/);
  });
});
