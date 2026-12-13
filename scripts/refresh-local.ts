import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, createReadStream, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util';
import { z } from 'zod';
import {
  assertSource, Azure, command, dataProtectionApi, failureMessage, latestRecoveryPoint, postgresApi,
  properties, readBackupConfig, resourceIds, sameId, storageApi, verifyInstance, verifyRestoreJob,
  verifyServer, verifyStorage, type BackupConfig, type Command,
} from './managed-backup.js';

const domainTables = [
  'PlayerResource', 'ClubSessionResource', 'GameResource', 'RatingEventResource',
  'PairingCohortResource', 'CheckInResource', 'ongoing_game_seats', 'sqlite_imports',
];
const archiveTables = [...domainTables, 'postgres_migrations', 'access_requests'];
const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

export interface RefreshOptions {
  latest: boolean;
  confirmSource?: string;
  maxSnapshotAgeHours: number;
  localEnv?: string;
  port: number;
}

function inside(path: string, directory: string) {
  const from = relative(directory, path);
  return from === '' || (!isAbsolute(from) && from !== '..' && !from.startsWith(`..${sep}`));
}

export function privatePath(path: string, home: string, worktrees: string[], directory = false) {
  if (!isAbsolute(path) || inside(path, join(home, 'Documents')) || inside(path, join(home, 'Library', 'CloudStorage'))
    || inside(path, join(home, 'Library', 'Mobile Documents'))
    || worktrees.some((tree) => inside(path, tree))) {
    throw new Error('Private refresh files must be outside every worktree/build context and shared/synced Documents.');
  }
  const resolved = realpathSync(path);
  if (resolved !== path) throw new Error('Private refresh paths must be canonical, without symlink components.');
  for (let parent = directory ? path : dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (existsSync(join(parent, '.git'))) throw new Error('Private refresh files cannot be inside any Git worktree.');
  }
  const stat = lstatSync(path);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || (stat.mode & 0o077) !== 0
    || stat.uid !== process.getuid?.()) {
    throw new Error('Private refresh files/directories require current-user ownership and mode 600/700.');
  }
  return path;
}

function ignoredUntracked(root: string, name: string, run: Command) {
  if (run('git', ['-C', root, 'ls-files', '--cached', '--', name])
    || run('git', ['-C', root, 'check-ignore', '--no-index', '--', name]) !== name) {
    throw new Error('Local .env and its atomic temporary file must be Git-ignored and untracked.');
  }
}

export function localEnvPath(path: string, home: string, worktrees: string[], run: Command) {
  const tree = worktrees.find((root) => path === join(root, '.env'));
  if (tree) {
    if (realpathSync(path) !== path || realpathSync(run('git', ['-C', tree, 'rev-parse', '--show-toplevel'])) !== tree) {
      throw new Error('Local .env must be canonical, without symlinks, at a verified worktree root.');
    }
    ignoredUntracked(tree, '.env', run);
  } else {
    privatePath(path, home, worktrees);
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
    throw new Error('Local environment requires a current-user-owned mode-600 regular file.');
  }
  return path;
}

function privateDirectory(path: string, home: string, worktrees: string[]) {
  const pending: string[] = [];
  let parent = path;
  while (!existsSync(parent)) {
    pending.unshift(parent);
    parent = dirname(parent);
  }
  if (realpathSync(parent) !== parent || !lstatSync(parent).isDirectory()) {
    throw new Error('Refusing a symlink/non-directory private storage ancestor.');
  }
  for (const directory of pending) mkdirSync(directory, { mode: 0o700 });
  return privatePath(path, home, worktrees, true);
}

export function localConnection(value: string, expectedTest = false) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || url.search || url.hash || !url.username || !url.password
    || (expectedTest ? url.port !== '55432' || url.pathname !== '/postgres'
      : !/^\d+$/.test(url.port) || !['/sunset_dev', '/sunset_refresh'].includes(url.pathname)
        || Number(url.port) < 55432)) {
    throw new Error('Local database URLs must be explicit loopback development connections; TEST_DATABASE_URL must remain 55432/postgres.');
  }
  return url;
}

export function validateLocalEnv(text: string, config: BackupConfig, port: number) {
  const env = parseEnv(text);
  const old = localConnection(env.DATABASE_URL ?? '');
  const test = localConnection(env.TEST_DATABASE_URL ?? '', true);
  if (port < 55433 || port > 65535 || !Number.isInteger(port) || String(port) === old.port || String(port) === test.port
    || Object.keys(env).some((key) => key.startsWith('PG') && key !== 'PGSCHEMA')
    || !['public', 'sunset'].includes(env.PGSCHEMA ?? 'public')
    || !['127.0.0.1', 'localhost'].includes(env.HOST ?? '')
    || env.PORT !== '4180'
    || !['http://localhost:4180', 'http://127.0.0.1:4180'].includes(env.SUNSET_CHESS_PUBLIC_ORIGIN ?? '')
    || !env.ENTRA_CLIENT_SECRET || !env.SUNSET_CHESS_SESSION_SECRET || !env.ENTRA_ALLOWED_USER_IDS
    || !z.string().uuid().safeParse(env.ENTRA_CLIENT_ID).success
    || [config.clientId, config.agentClientId].includes(env.ENTRA_CLIENT_ID?.toLowerCase() ?? '')
    || !z.string().uuid().safeParse(env.ENTRA_TENANT_ID).success) {
    throw new Error('Refusing unsafe local config: preserve a separate development audience, local secrets/access, loopback app, and distinct fresh/synthetic database ports.');
  }
  return { env, old };
}

export function switchEnvText(text: string, url: string) {
  // parseEnv handles quoted/multiline values; refuse ambiguous DB assignments rather than rewriting secrets.
  const lines = text.split('\n');
  for (const key of ['DATABASE_URL', 'PGSCHEMA']) {
    const matches = lines.filter((line) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line));
    if (matches.length > 1 || (matches[0] && !new RegExp(`^${key}=[^\\r\\n]*$`).test(matches[0]))) {
      throw new Error('Database/schema assignments must be unique, unindented single-line KEY=value entries.');
    }
  }
  const replace = (key: string, value: string) => {
    const index = lines.findIndex((line) => line.startsWith(`${key}=`));
    if (index >= 0) lines[index] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  };
  replace('DATABASE_URL', url);
  replace('PGSCHEMA', 'sunset');
  const result = lines.join('\n');
  const before = parseEnv(text);
  const after = parseEnv(result);
  for (const [key, value] of Object.entries(before)) {
    if (!['DATABASE_URL', 'PGSCHEMA'].includes(key) && after[key] !== value) {
      throw new Error('Local environment preservation failed; no config switch is allowed.');
    }
  }
  if (after.DATABASE_URL !== url || after.PGSCHEMA !== 'sunset') throw new Error('Invalid local config rewrite.');
  return result;
}

function databaseBlobName(config: BackupConfig, blob: string) {
  const suffix = `_database_${config.postgresDatabase}.sql`;
  const uuid = blob.endsWith(suffix) ? blob.slice(0, -suffix.length) : '';
  return uuid === uuid.toLowerCase() && z.string().uuid().safeParse(uuid).success;
}

export function verifyBlobName(config: BackupConfig, blob: string) {
  if (!databaseBlobName(config, blob)) {
    throw new Error('Expected a root <canonical-uuid>_database_sunset_chess.sql blob, never a path, URL, companion script or another database.');
  }
}

const blobSchema = z.object({
  name: z.string(),
  properties: z.object({
    blobType: z.literal('BlockBlob'), contentLength: z.number().int().positive(),
    etag: z.string().regex(/^(?:0x[a-fA-F0-9]+|"0x[a-fA-F0-9]+")$/), lastModified: z.iso.datetime({ offset: true }),
  }),
});
const restoreJobSchema = z.object({
  id: z.string(),
  properties: z.object({
    operationCategory: z.literal('Restore'), status: z.string(),
    dataSourceId: z.string(), backupInstanceId: z.string(),
    startTime: z.iso.datetime({ offset: true }), endTime: z.iso.datetime({ offset: true }).nullish(),
    extendedInfo: z.object({
      recoveryDestination: z.string().nullish(),
      sourceRecoverPoint: z.object({ recoveryPointID: z.string().nullish() }).nullish(),
    }).nullish(),
  }),
});

function discoverManagedExport(azure: Azure, point: ReturnType<typeof latestRecoveryPoint>, now: number) {
  const config = azure.config;
  const ids = resourceIds(config);
  const prefix = `${ids.vault}/backupJobs/`;
  const jobs = azure.list(`${ids.vault}/backupJobs`, dataProtectionApi).flatMap((value) => {
    const listed = z.object({
      id: z.string(),
      properties: z.object({
        operationCategory: z.string(), dataSourceId: z.string().nullish(), backupInstanceId: z.string().nullish(),
      }),
    }).parse(value);
    if (listed.properties.operationCategory !== 'Restore'
      || (listed.properties.dataSourceId && !sameId(listed.properties.dataSourceId, ids.server))
      || (listed.properties.backupInstanceId && !sameId(listed.properties.backupInstanceId, ids.instance))) return [];
    if (!sameId(listed.id.slice(0, prefix.length), prefix)
      || !z.string().uuid().safeParse(listed.id.slice(prefix.length)).success) {
      throw new Error('Restore job listing contains an unexpected vault/job identity.');
    }
    const raw = azure.rest('get', listed.id, dataProtectionApi);
    const job = restoreJobSchema.parse(raw);
    if (!sameId(job.id, listed.id) || !sameId(job.properties.dataSourceId, ids.server)
      || !sameId(job.properties.backupInstanceId, ids.instance)) {
      throw new Error('Restore job detail source/identity differs from the selected backup instance.');
    }
    if (!['Completed', 'CompletedWithWarnings', 'Failed', 'Cancelled', 'Canceled'].includes(job.properties.status)) {
      throw new Error('A restore for this source is in progress or has an unknown state; wait for its terminal result before local refresh.');
    }
    return [{ raw, job }];
  }).sort((a, b) => Date.parse(b.job.properties.startTime) - Date.parse(a.job.properties.startTime));
  const selected = jobs.find(({ raw, job }) => {
    const info = job.properties.extendedInfo;
    if (info?.recoveryDestination && info.recoveryDestination !== ids.containerUrl) return false;
    if (info?.sourceRecoverPoint?.recoveryPointID && info.sourceRecoverPoint.recoveryPointID !== point.name) return false;
    verifyRestoreJob(config, raw, point.name);
    return true;
  });
  if (!selected) {
    throw new Error('No completed Restore as Files export for the latest snapshot. Commander must export that point to the configured container; no BackupNow, automatic cloud restore or stale fallback was performed.');
  }
  const window = z.object({
    startTime: z.iso.datetime({ offset: true }), endTime: z.iso.datetime({ offset: true }),
  }).parse(selected.job.properties);
  const start = Date.parse(window.startTime);
  const end = Date.parse(window.endTime);
  if (start < Date.parse(point.properties.recoveryPointTime) || end < start || end > now) {
    throw new Error('Selected managed restore job has invalid snapshot/start/end timing.');
  }
  if (jobs.some(({ job }) => !sameId(job.id, selected.job.id)
    && (!job.properties.extendedInfo?.recoveryDestination || job.properties.extendedInfo.recoveryDestination === ids.containerUrl)
    && Date.parse(job.properties.startTime) <= end
    && (!job.properties.endTime || Date.parse(job.properties.endTime) >= start))) {
    throw new Error('Ambiguous overlapping restore jobs in the shared export container; no blob can be safely attributed.');
  }
  const storageArgs = [
    '--account-name', config.managedBackup.restoreStorageAccount,
    '--container-name', config.managedBackup.restoreContainer, '--auth-mode', 'login',
  ];
  const candidates = z.array(z.object({ name: z.string() }).passthrough()).parse(JSON.parse(azure.cli([
    'storage', 'blob', 'list', ...storageArgs, '--num-results', '*',
  ]))).filter((blob) => databaseBlobName(config, blob.name)).map((blob) => blobSchema.parse(blob))
    .filter((blob) => Date.parse(blob.properties.lastModified) >= start && Date.parse(blob.properties.lastModified) <= end);
  if (candidates.length !== 1) {
    throw new Error('Expected exactly one latest-job-window database blob; export is missing, stale or ambiguous. No older export will be substituted.');
  }
  const listedBlob = candidates[0];
  const blobArgs = [...storageArgs, '--name', listedBlob.name];
  const blob = blobSchema.parse(JSON.parse(azure.cli(['storage', 'blob', 'show', ...blobArgs])));
  // Azure list omits ETag quotes while show includes them; retain show's tag for If-Match.
  const comparable = (value: typeof blob) => ({
    ...value, properties: { ...value.properties, etag: value.properties.etag.replaceAll('"', '') },
  });
  if (!isDeepStrictEqual(comparable(blob), comparable(listedBlob))) {
    throw new Error('Selected blob metadata changed during discovery; refusing an unpinned export.');
  }
  return { jobId: selected.job.id, blob, blobArgs };
}

export function archiveRestoreList(list: string, config: BackupConfig) {
  if (!new RegExp(`^;\\s+dbname: ${config.postgresDatabase}\\s*$`, 'm').test(list)
    || !/^;\s+Dumped from database version: 16(?:\.|\s|$)/m.test(list)
    || !/^;\s+Dumped by pg_dump version: 16(?:\.|\s|$)/m.test(list)) {
    throw new Error('INTEGRATION BLOCKER: native archive database/version provenance differs from sunset_chess/PG16.');
  }
  const tables = new Set<string>();
  const output = list.split('\n').map((line) => {
    if (line.startsWith(';') || !line.trim()) return line;
    if (!/^\d+; \d+ \d+ /.test(line)) throw new Error('Invalid native archive TOC.');
    if (/^\d+; \d+ \d+ TABLE sunset(?:\s|$)/.test(line)) {
      const table = /^\d+; \d+ \d+ TABLE sunset ([a-zA-Z0-9_]+) \S+$/.exec(line)?.[1];
      if (!table) throw new Error('Unsupported application table identifier in managed archive; review its data/authority boundary first.');
      if (!archiveTables.includes(table)) throw new Error('Unexpected application table in managed archive; review its data/authority boundary first.');
      tables.add(table);
    }
    // Schema is restored, but production access requests/roles are NEVER imported.
    return /^\d+; \d+ \d+ TABLE DATA sunset access_requests /.test(line) ? `;${line}` : line;
  });
  if (![...domainTables, 'postgres_migrations'].every((table) => tables.has(table))) {
    throw new Error('Managed archive lacks the expected sunset schema/domain tables; no local config switch.');
  }
  return output.join('\n');
}

function pgEnvironment(url: URL, base: NodeJS.ProcessEnv = process.env) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
    !key.startsWith('PG') && !['DATABASE_URL', 'TEST_DATABASE_URL'].includes(key)));
  return {
    ...env, PGHOST: '127.0.0.1', PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1),
    PGSSLMODE: 'disable', PGCONNECT_TIMEOUT: '10',
  };
}

function psql(run: Command, url: URL, sql: string) {
  return run('psql', ['-X', '--no-password', '--no-psqlrc', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1'], {
    input: sql, env: pgEnvironment(url),
  });
}

const approvalSchema = z.array(z.object({
  tenant_id: z.string().uuid(), user_id: z.guid(),
  display_name: z.string().min(1).max(120), status: z.enum(['pending', 'approved', 'denied', 'revoked']),
  requested_at: z.string(), reviewed_at: z.string().nullable(),
  reviewer_tenant_id: z.string().uuid().nullable(), reviewer_user_id: z.guid().nullable(),
  role: z.enum(['user', 'admin']), username: z.string().nullable(), email: z.string().nullable(),
}).strict()).max(1000);

function preserveLocalApprovals(run: Command, old: URL, schema: string) {
  const relation = `${identifier(schema)}.access_requests`;
  const exists = psql(run, old, `SELECT to_regclass(${literal(relation)}) IS NOT NULL;`);
  if (exists === 'f') return [];
  if (exists !== 't') throw new Error('Could not establish the old local approval table.');
  return approvalSchema.parse(JSON.parse(psql(run, old, `
    SELECT coalesce(json_agg(local_approvals), '[]'::json) FROM (
      SELECT tenant_id, user_id, display_name, status, requested_at, reviewed_at,
             reviewer_tenant_id, reviewer_user_id, role, username, email
      FROM ${relation} ORDER BY tenant_id, user_id
    ) local_approvals;
  `)));
}

const countsSql = `SELECT json_object_agg(name, count) FROM (${
  domainTables.map((table) => `SELECT ${literal(table)} AS name, count(*) AS count FROM sunset.${identifier(table)}`).join(' UNION ALL ')
}) counts;`;
const countsSchema = z.record(z.string(), z.number().int().nonnegative());

async function checksum(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function assertPortFree(port: number) {
  await new Promise<void>((success, failure) => {
    const server = createServer();
    server.once('error', () => failure(new Error('Requested loopback restore port is unavailable; no existing service will be stopped.')));
    server.listen(port, '127.0.0.1', () => server.close((error) => error ? failure(error) : success()));
  });
}

export async function refreshLocal(
  config: BackupConfig,
  options: RefreshOptions,
  dependencies: { run?: Command; home?: string; now?: number; checkPort?: typeof assertPortFree; pause?: typeof setTimeout } = {},
) {
  assertSource(config, options.confirmSource);
  if (!options.latest) throw new Error('Explicit --latest selection is required; this does NOT request a fresh BackupNow.');
  if (!Number.isFinite(options.maxSnapshotAgeHours) || options.maxSnapshotAgeHours <= 0) {
    throw new Error('Pass an explicit positive --max-snapshot-age-hours; no freshness default is assumed.');
  }
  const run = dependencies.run ?? command;
  const home = realpathSync(dependencies.home ?? homedir());
  const worktrees = run('git', ['worktree', 'list', '--porcelain'])
    .split('\n').filter((line) => line.startsWith('worktree ')).map((line) => realpathSync(line.slice(9)));
  if (!worktrees.length) throw new Error('Cannot establish every repository worktree/build context.');
  const defaultEnv = () => {
    const root = realpathSync(run('git', ['rev-parse', '--show-toplevel']));
    if (!worktrees.includes(root)) throw new Error('Default local .env requires the current verified repository worktree.');
    return join(root, '.env');
  };
  const envPath = localEnvPath(options.localEnv ?? defaultEnv(), home, worktrees, run);
  const originalEnv = readFileSync(envPath, 'utf8');
  const local = validateLocalEnv(originalEnv, config, options.port);
  // Validate rewrite support before downloading or provisioning any local storage.
  switchEnvText(originalEnv, 'postgresql://sunset_dev:placeholder@127.0.0.1:55433/sunset_refresh');
  await (dependencies.checkPort ?? assertPortFree)(options.port);
  for (const tool of ['psql', 'pg_restore']) {
    if (!/\(PostgreSQL\) 16(?:\.|\s|$)/.test(run(tool, ['--version']))) throw new Error('Native PostgreSQL 16 psql and pg_restore are required.');
  }
  const azure = new Azure(config, run);
  const ids = resourceIds(config);
  azure.authenticate();
  verifyServer(config, azure.rest('get', ids.server, postgresApi));
  verifyInstance(config, azure.rest('get', ids.instance, dataProtectionApi));
  verifyStorage(config, azure.rest('get', ids.storage, storageApi));
  const container = properties(azure.rest('get', ids.container, storageApi));
  if (container.publicAccess !== 'None') throw new Error('Restore container must disable anonymous public blob access.');
  const point = latestRecoveryPoint(config, azure.list(`${ids.instance}/recoveryPoints`, dataProtectionApi),
    options.maxSnapshotAgeHours, dependencies.now);
  console.log(`Selected LATEST snapshot ${point.properties.recoveryPointTime}; age ${point.ageHours.toFixed(2)} hours. Not a fresh BackupNow; no fallback is permitted.`);
  const { jobId, blob, blobArgs } = discoverManagedExport(azure, point, dependencies.now ?? Date.now());
  const approvals = preserveLocalApprovals(run, local.old, local.env.PGSCHEMA ?? 'public');

  const root = join(home, '.local', 'share', 'sunset-chess', 'backups', 'managed-refresh');
  privateDirectory(root, home, worktrees);
  const id = randomUUID();
  const directory = join(root, `refresh-${id}`);
  mkdirSync(directory, { mode: 0o700 });
  const write = (name: string, value: string) => {
    const path = join(directory, name);
    writeFileSync(path, value, { mode: 0o600, flag: 'wx', flush: true });
    return path;
  };
  const dump = write('sunset_chess.sql', '');
  const name = `sunset-private-refresh-${id}`;
  const volume = `${name}-data`;
  const password = randomBytes(32).toString('hex');
  const url = new URL(`postgresql://sunset_dev:${password}@127.0.0.1:${options.port}/sunset_refresh`);
  let containerCreated = false;
  let containerAttempted = false;
  let volumeCreated = false;
  let switched = false;
  let stage = 'download';
  try {
    azure.cli(['storage', 'blob', 'download', ...blobArgs, '--file', dump,
      '--if-match', blob.properties.etag, '--validate-content', '--no-progress'], 'none');
    privatePath(dump, home, worktrees);
    if (statSync(dump).size !== blob.properties.contentLength) throw new Error('Downloaded archive length differs from the pinned blob.');
    stage = 'native archive provenance';
    const descriptor = openSync(dump, constants.O_RDONLY | constants.O_NOFOLLOW);
    const magic = Buffer.alloc(5);
    try { readSync(descriptor, magic, 0, 5, 0); } finally { closeSync(descriptor); }
    if (magic.toString('ascii') !== 'PGDMP') {
      throw new Error('INTEGRATION BLOCKER: managed .sql output is not a PGDMP custom archive. Plain SQL/directory/tar adapters are NOT implemented; no scripts are executed or config switched.');
    }
    const sha256 = await checksum(dump);
    const list = archiveRestoreList(run('pg_restore', ['--list', dump]), config);
    const toc = write('restore.list', list);
    if (run('docker', ['volume', 'ls', '--filter', `name=^${volume}$`, '--format', '{{.Name}}'])
      || run('docker', ['ps', '--all', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'])) {
      throw new Error('Refusing an existing container/volume; no local storage will be reused.');
    }
    const envFile = write('local-postgres.env', `POSTGRES_USER=sunset_refresh_admin\nPOSTGRES_DB=sunset_refresh\nPOSTGRES_PASSWORD=${password}\n`);
    stage = 'new isolated storage/readiness';
    run('docker', ['volume', 'create', '--label', `sunset-chess.managed-refresh=${id}`, volume]);
    if (run('docker', ['volume', 'inspect', '--format', '{{ index .Labels "sunset-chess.managed-refresh" }}', volume]) !== id) {
      throw new Error('New volume ownership label differs; refusing storage reuse.');
    }
    volumeCreated = true;
    containerAttempted = true;
    run('docker', [
      'run', '--detach', '--name', name, '--label', `sunset-chess.managed-refresh=${id}`,
      '--cpus=1', '--memory=1536m', '--env-file', envFile,
      '--health-cmd', 'pg_isready -q -U sunset_refresh_admin -d sunset_refresh',
      '--health-interval', '1s', '--health-timeout', '3s', '--health-retries', '60',
      '--publish', `127.0.0.1:${options.port}:5432`,
      '--mount', `type=volume,source=${volume},target=/var/lib/postgresql/data`,
      'postgres:16', '-c', 'max_wal_size=256MB',
    ]);
    containerCreated = true;
    if (run('docker', ['inspect', '--format', '{{ index .Config.Labels "sunset-chess.managed-refresh" }}', name]) !== id) {
      throw new Error('New container ownership label differs; refusing to restore.');
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (run('docker', ['inspect', '--format', '{{.State.Running}}', name]) !== 'true') {
        throw new Error('New isolated PostgreSQL container is not running.');
      }
      const state = run('docker', ['inspect', '--format', '{{.State.Health.Status}}', name]);
      if (state === 'healthy') break;
      if (state !== 'starting') throw new Error('New isolated PostgreSQL failed readiness.');
      if (attempt === 59) throw new Error('New isolated PostgreSQL did not become ready.');
      await (dependencies.pause ?? setTimeout)(1000);
    }
    stage = 'native isolated restore';
    const adminUrl = new URL(url);
    adminUrl.username = 'sunset_refresh_admin';
    psql(run, adminUrl, `
      CREATE ROLE sunset_dev LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${literal(password)};
      ALTER DATABASE sunset_refresh OWNER TO sunset_dev;
      CREATE SCHEMA sunset AUTHORIZATION sunset_dev;
    `);
    run('pg_restore', [
      '--dbname', 'sunset_refresh', '--no-password', '--exit-on-error', '--single-transaction',
      '--no-owner', '--no-acl', '--no-tablespaces', '--no-security-labels', '--no-publications', '--no-subscriptions',
      '--schema', 'sunset', '--use-list', toc, dump,
    ], { env: pgEnvironment(url) });
    const before = countsSchema.parse(JSON.parse(psql(run, url, countsSql)));
    psql(run, url, `
      DO $$ BEGIN
        IF to_regclass('sunset.access_requests') IS NOT NULL THEN
          IF EXISTS (SELECT 1 FROM sunset.access_requests) THEN
            RAISE EXCEPTION 'Production access records must not be restored';
          END IF;
        END IF;
      END $$;
    `);
    stage = 'local migrations';
    const childEnv = { ...pgEnvironment(url), DATABASE_URL: url.href, PGSCHEMA: 'sunset' };
    run(process.execPath, [
      resolve(import.meta.dirname, '../node_modules/tsx/dist/cli.mjs'),
      resolve(import.meta.dirname, 'migrate-postgres.ts'),
    ], { env: childEnv });
    stage = 'table/migration/constraint verification';
    const after = countsSchema.parse(JSON.parse(psql(run, url, countsSql)));
    if (!domainTables.every((table) => before[table] === after[table]) || Object.keys(after).length !== domainTables.length) {
      throw new Error('Domain table counts changed during local migrations; refusing config switch.');
    }
    const verification = JSON.parse(psql(run, url, `
      SELECT json_build_object(
        'migrations', (SELECT json_agg(version ORDER BY version) FROM sunset.postgres_migrations),
        'constraints', (SELECT count(*) FROM pg_constraint WHERE connamespace='sunset'::regnamespace),
        'invalid', (SELECT count(*) FROM pg_constraint WHERE connamespace='sunset'::regnamespace AND NOT convalidated),
        'authorityRows', (SELECT count(*) FROM sunset.access_requests)
      );
    `));
    z.object({
      migrations: z.tuple([z.literal(1), z.literal(2), z.literal(3)]),
      constraints: z.number().int().positive(), invalid: z.literal(0), authorityRows: z.literal(0),
    }).parse(verification);
    stage = 'local-only approvals';
    const approvalJson = literal(JSON.stringify(approvals));
    psql(run, url, `
      SET standard_conforming_strings=on;
      BEGIN;
      INSERT INTO sunset.access_requests
        SELECT * FROM json_populate_recordset(NULL::sunset.access_requests, ${approvalJson}::json);
      COMMIT;
    `);
    const imported = preserveLocalApprovals(run, url, 'sunset');
    if (JSON.stringify(imported) !== JSON.stringify(approvals)) throw new Error('Local approved identities/roles did not survive the isolated restore.');
    const finalPoint = latestRecoveryPoint(config, [point], options.maxSnapshotAgeHours, dependencies.now);
    write('verification.json', JSON.stringify({
      source: ids.server, database: config.postgresDatabase, schema: 'sunset',
      recoveryPoint: point.name, snapshotUtc: point.properties.recoveryPointTime, snapshotAgeHours: finalPoint.ageHours,
      restoreJob: jobId, blob: blob.name, etag: blob.properties.etag,
      sha256, verification, tableCounts: after, localApprovals: approvals.length,
      container: name, volume, port: options.port,
    }, null, 2));
    write('SHA256SUMS', `${sha256}  sunset_chess.sql\n`);
    write('previous-app.env', originalEnv);
    rmSync(envFile);
    // Keep an independently usable rollback env; never stop or overwrite the old database.
    const replacement = switchEnvText(originalEnv, url.href);
    stage = 'atomic private config switch';
    localEnvPath(envPath, home, worktrees, run);
    if (readFileSync(envPath, 'utf8') !== originalEnv) throw new Error('Local config changed during restore; refusing to overwrite concurrent edits.');
    const pending = `${envPath}.managed-refresh-${id}`;
    const envTree = worktrees.find((tree) => envPath === join(tree, '.env'));
    if (envTree) ignoredUntracked(envTree, basename(pending), run);
    writeFileSync(pending, replacement, { mode: 0o600, flag: 'wx', flush: true });
    try {
      const currentApprovals = preserveLocalApprovals(run, local.old, local.env.PGSCHEMA ?? 'public');
      if (!isDeepStrictEqual(currentApprovals, approvals)) {
        throw new Error('Old local approvals/roles changed during refresh; refusing to lose a concurrent approval or demotion.');
      }
      if (readFileSync(envPath, 'utf8') !== originalEnv) throw new Error('Local config changed during restore; refusing to overwrite concurrent edits.');
      renameSync(pending, envPath);
      switched = true;
    } finally { if (existsSync(pending)) rmSync(pending); }
    console.log(`Verified private local refresh and switched only DATABASE_URL/PGSCHEMA. Port ${options.port}; backup/report ${directory}. Old local storage retained; app restart/manual QA belongs to Commander. Tests remain synthetic on 55432/postgres.`);
    return { directory, container: name, volume, port: options.port, sha256 };
  } catch (failure) {
    if (switched) throw new Error('Local config WAS switched after verification, but final reporting failed; inspect the new local target before retrying.', { cause: failure });
    const cleanupErrors: unknown[] = [];
    const scratch = join(directory, 'local-postgres.env');
    try { if (existsSync(scratch)) rmSync(scratch); } catch (error) { cleanupErrors.push(error); }
    if (!switched) {
      // The exact newly-created helper is disposable; failed storage is retained for explicit review.
      console.error(`Refresh FAILED at ${stage}; config was not switched. ${volumeCreated ? `New failed volume retained: ${volume}. ` : ''}Private attempt directory: ${directory}. No old storage was modified.`);
      if (containerCreated || containerAttempted) {
        try {
          const own = run('docker', ['ps', '--all', '--filter', `name=^/${name}$`,
            '--filter', `label=sunset-chess.managed-refresh=${id}`, '--format', '{{.ID}}']);
          if (own) {
            if (!/^[a-f0-9]{12,64}$/.test(own)) throw new Error('Unexpected cleanup container identity; inspect only this attempt manually.');
            run('docker', ['rm', '--force', own]);
          }
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const file of [dump, join(directory, 'SHA256SUMS'), join(directory, 'verification.json')]) {
        try { if (existsSync(file)) rmSync(file); } catch (error) { cleanupErrors.push(error); }
      }
    }
    if (cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], `Refresh failed at ${stage} AND exact-attempt cleanup failed; ${failureMessage(failure)}. Inspect the reported attempt/container/config status manually.`);
    throw failure;
  }
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      apply: { type: 'boolean', default: false }, latest: { type: 'boolean', default: false },
      'confirm-source': { type: 'string' },
      'max-snapshot-age-hours': { type: 'string' }, 'local-env': { type: 'string' },
      port: { type: 'string', default: '55433' },
    },
  });
  const config = readBackupConfig();
  if (!values.apply) {
    console.log(JSON.stringify({
      dryRun: true, source: resourceIds(config).server,
      selection: 'Discover latest point, newest completed matching Restore as Files job, and exactly one job-window-bound root UUID_database_sunset_chess.sql blob. No BackupNow or automatic cloud restore.',
      localEnv: values['local-env'] ?? 'Current verified worktree/.env, only if canonical, owned, mode 600, ignored and untracked.',
      prerequisites: 'A completed managed export for the latest point, own Entra Blob Data Reader, PG16 native tools. Every archive still requires PGDMP/PG16/sunset validation and a full isolated restore.',
      port: Number(values.port), syntheticTests: '55432/postgres', modifiesCloud: false,
      warning: 'No env/archive/cloud access occurs during dry-run. --apply verifies fully, then atomically switches only the private local DATABASE_URL and PGSCHEMA.',
    }, null, 2));
    return;
  }
  await refreshLocal(config, {
    latest: values.latest, confirmSource: values['confirm-source'],
    maxSnapshotAgeHours: Number(values['max-snapshot-age-hours']),
    localEnv: values['local-env'], port: Number(values.port),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(failureMessage(error));
    process.exitCode = 1;
  });
}
