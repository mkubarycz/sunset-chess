// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Azure, backupConfigSchema, CommandFailure, command, dataProtectionApi, exportLifecycleBody, failureMessage,
  infrastructurePlan, instanceBody, latestRecoveryPoint, policyBody, provisionManagedBackup,
  readBackupConfig, resourceIds, restoreFilesRequest, rolePlan, roles, verifyRestoreJob,
  verifyServer, verifyStorage, type BackupConfig, type Command,
} from './managed-backup.js';
import { main as setup } from './setup-managed-backup.js';
import { main as refresh } from './refresh-local.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

const principal = '11111111-1111-4111-8111-111111111111';
const pointName = '22222222-2222-4222-8222-222222222222';
const jobName = '33333333-3333-4333-8333-333333333333';
const now = Date.parse('2026-12-14T05:00:00Z');

export function configFixture(): BackupConfig {
  return backupConfigSchema.parse({
    subscriptionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    resourceGroup: 'synthetic-group', postgresServer: 'synthetic-server',
    postgresDatabase: 'sunset_chess', postgresSchema: 'sunset',
    clientId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    agentClientId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    unrelatedDeploymentField: 'preserve',
    managedBackup: {
      location: 'centralus', vault: 'synthetic-vault', policy: 'weekly-v1', instance: 'synthetic-server',
      restoreStorageAccount: 'syntheticrestore', restoreContainer: 'managed-exports',
      weeklyInterval: 'R/2026-12-13T04:00:00Z/P1W', retentionDays: 35, exportRetentionDays: 7,
      storagePublicNetworkAccess: 'Enabled', allowCrossTenantReplication: true, copyScope: 'FromAnyStorageAccount',
      allowBlobPublicAccess: false, allowSharedKeyAccess: false,
    },
  });
}

function providerFixture(config = configFixture()) {
  const ids = resourceIds(config);
  const records = new Map<string, unknown>([
    [ids.server, {
      id: ids.server, location: 'centralus',
      properties: { version: '16', state: 'Ready', storage: { storageSizeGB: 32, type: 'Premium_LRS' }, replica: { role: 'Primary' } },
    }],
    [`/subscriptions/${config.subscriptionId}/providers/Microsoft.DataProtection`, { registrationState: 'Registered' }],
  ]);
  const calls: string[][] = [];
  const run: Command = (file, args) => {
    expect(file).toBe('az');
    calls.push(args);
    if (args[0] === 'account') return JSON.stringify({ id: config.subscriptionId, tenantId: config.tenantId, user: { type: 'user' } });
    const url = new URL(args[args.indexOf('--url') + 1]);
    const id = url.pathname;
    const method = args[args.indexOf('--method') + 1];
    if (method === 'get') {
      if (!records.has(id)) throw new CommandFailure('ResourceNotFound', 'az');
      return JSON.stringify(records.get(id));
    }
    const body = JSON.parse(args[args.indexOf('--body') + 1]);
    if (method === 'post') {
      expect(body).toEqual({ backupInstance: instanceBody(config).properties });
      return 'null';
    }
    const resource = { id, ...body };
    if (id === ids.vault) resource.identity.principalId = principal;
    if (id === ids.instance) resource.properties.currentProtectionState = 'ProtectionConfigured';
    records.set(id, resource);
    return JSON.stringify(resource);
  };
  return { config, ids, records, calls, run, azure: new Azure(config, run) };
}

function pointFixture(config: BackupConfig, time = '2026-12-14T04:00:00Z') {
  return {
    id: `${resourceIds(config).instance}/recoveryPoints/${pointName}`, name: pointName,
    properties: {
      objectType: 'AzureBackupDiscreteRecoveryPoint', recoveryPointTime: time,
      recoveryPointState: 'Completed', recoveryPointType: 'Full',
    },
  };
}

function jobFixture(config: BackupConfig) {
  const ids = resourceIds(config);
  return {
    id: `${ids.vault}/backupJobs/${jobName}`,
    properties: {
      status: 'Completed', operationCategory: 'Restore', dataSourceId: ids.server,
      backupInstanceId: ids.instance,
      extendedInfo: { recoveryDestination: ids.containerUrl, sourceRecoverPoint: { recoveryPointID: pointName } },
    },
  };
}

describe('guarded managed infrastructure', () => {
  it('accepts the Azure region display name without accepting another region', () => {
    const config = configFixture();
    const server = {
      id: resourceIds(config).server, location: 'Central US',
      properties: {
        version: '16', state: 'Ready',
        storage: { storageSizeGB: 32, type: 'Premium_LRS' },
        replica: { role: 'Primary' },
      },
    };
    expect(() => verifyServer(config, server)).not.toThrow();
    expect(() => verifyServer(config, { ...server, location: 'East US' })).toThrow(/source ID\/region/);
  });

  it('provisions only owned managed resources and exact vault-only role scopes, then reruns without writes', async () => {
    const { config, ids, calls, azure } = providerFixture();
    const result = await provisionManagedBackup(azure, true);
    expect(result.expectedDatabaseInclusion).toBe('NOT YET VERIFIED');
    const grants = rolePlan(config, principal);
    expect(grants.map((grant) => grant.id.split('/providers/Microsoft.Authorization')[0]))
      .toEqual([ids.server, ids.group, ids.storage]);
    expect(grants.map((grant) => grant.body.properties.roleDefinitionId.split('/').at(-1)))
      .toEqual([roles.ltr, roles.reader, roles.blobContributor]);
    expect(grants.every((grant) => grant.body.properties.principalId === principal)).toBe(true);
    expect(grants).toEqual(rolePlan(config, principal));
    const writes = calls.filter((args) => ['put', 'post'].includes(args[args.indexOf('--method') + 1])).length;
    await provisionManagedBackup(azure, true);
    expect(calls.filter((args) => ['put', 'post'].includes(args[args.indexOf('--method') + 1]))).toHaveLength(writes);
    expect(calls.flat().join(' ')).not.toMatch(/containerapp|firewall|Microsoft.Network|listKeys|register/);
    expect(JSON.stringify(policyBody(config))).toContain('/P1W');
    expect(config.unrelatedDeploymentField).toBe('preserve');
  });

  it('waits for a newly created protection instance to become visible without recreating it', async () => {
    const fixture = providerFixture();
    let created = false;
    let missingReads = 0;
    const run: Command = (file, args, options) => {
      const urlIndex = args.indexOf('--url');
      const id = urlIndex < 0 ? '' : new URL(args[urlIndex + 1]).pathname;
      const method = args[args.indexOf('--method') + 1];
      if (id === fixture.ids.instance && method === 'get' && created && missingReads++ < 2) {
        throw new CommandFailure('UserErrorGenericResourceNotFound', 'az');
      }
      const result = fixture.run(file, args, options);
      if (id === fixture.ids.instance && method === 'put') created = true;
      return result;
    };
    const pause = vi.fn().mockResolvedValue(undefined);
    await provisionManagedBackup(new Azure(fixture.config, run), true, pause);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(fixture.calls.filter((args) => args.includes('put')
      && args.some((arg) => arg.includes(`${fixture.ids.instance}?`)))).toHaveLength(1);
  });

  it('fails before any write for mismatched ownership, private copy scope, replicas, or missing role approval', async () => {
    const fixture = providerFixture();
    await expect(provisionManagedBackup(fixture.azure, false)).rejects.toThrow(/approve-vault-role/);
    expect(fixture.calls).toHaveLength(0);
    const vault = infrastructurePlan(fixture.config)[0];
    fixture.records.set(vault.id, { id: vault.id, ...vault.body, tags: { managedBy: 'someone-else', sourceServer: fixture.ids.server } });
    await expect(provisionManagedBackup(fixture.azure, true)).rejects.toThrow(/ownership/);
    expect(fixture.calls.some((args) => args.includes('put'))).toBe(false);
    expect(() => verifyServer(fixture.config, { id: fixture.ids.server, location: 'centralus', properties: { version: '16', state: 'Ready', storage: { storageSizeGB: 32, type: 'PremiumV2_LRS' }, replica: { role: 'Replica' } } })).toThrow();
    const storage = infrastructurePlan(fixture.config)[1];
    expect(() => verifyStorage(fixture.config, { id: storage.id, ...storage.body, properties: { ...storage.body.properties, allowedCopyScope: 'AAD' } })).toThrow(/copy scope/);
  });

  it('keeps already-Registered provider read-only and refuses schedule/security drift or provider errors', async () => {
    const { config, azure, ids, records, calls } = providerFixture();
    const policy = policyBody(config);
    policy.properties.policyRules[0].name = 'Unreviewed';
    records.set(ids.policy, { id: ids.policy, ...policy });
    await expect(provisionManagedBackup(azure, true)).rejects.toThrow(/drift/);
    expect(calls.some((args) => args.includes('put'))).toBe(false);
    const broken = new Azure(config, () => { throw new CommandFailure('AuthorizationFailed', 'az'); });
    expect(() => broken.optional(ids.vault, dataProtectionApi)).toThrow(/AuthorizationFailed/);
    expect(() => backupConfigSchema.parse({
      ...config, managedBackup: { ...config.managedBackup, weeklyInterval: 'R/2026-12-13T04:00:00Z/P1D' },
    })).toThrow();
  });

  it('upgrades only the exact known ineffective legacy lifecycle prefix, then reruns without writes', async () => {
    const f = providerFixture();
    await provisionManagedBackup(f.azure, true);
    const id = `${f.ids.storage}/managementPolicies/default`;
    const legacy = exportLifecycleBody(f.config);
    legacy.properties.policy.rules[0].definition.filters.prefixMatch = [`${f.config.managedBackup.restoreContainer}/managed-refresh-`];
    f.records.set(id, { id, ...legacy });
    f.calls.splice(0);
    await provisionManagedBackup(f.azure, true);
    const writes = f.calls.filter((args) => args.includes('put') || args.includes('post'));
    expect(writes).toHaveLength(1);
    expect(writes[0][writes[0].indexOf('--url') + 1]).toContain(`${id}?`);
    expect(JSON.parse(writes[0][writes[0].indexOf('--body') + 1])).toEqual(exportLifecycleBody(f.config));
    f.calls.splice(0);
    await provisionManagedBackup(f.azure, true);
    expect(f.calls.some((args) => args.includes('put') || args.includes('post'))).toBe(false);
  });

  it.each(['policy', 'security', 'source'])('refuses the lifecycle upgrade for unknown %s drift before any write', async (drift) => {
    const f = providerFixture();
    await provisionManagedBackup(f.azure, true);
    const id = `${f.ids.storage}/managementPolicies/default`;
    const legacy = exportLifecycleBody(f.config);
    legacy.properties.policy.rules[0].definition.filters.prefixMatch = [`${f.config.managedBackup.restoreContainer}/managed-refresh-`];
    if (drift === 'policy') Object.assign(legacy.properties.policy.rules[0].definition.filters, { unknownFilter: true });
    f.records.set(id, { id, ...legacy });
    if (drift !== 'policy') {
      const storage = infrastructurePlan(f.config)[1].body;
      f.records.set(f.ids.storage, {
        id: f.ids.storage, ...storage,
        ...(drift === 'source' ? { tags: { managedBy: 'sunset-chess-managed-backup-v1', sourceServer: '/another-source' } } : {}),
        properties: { ...storage.properties, ...(drift === 'security' ? { allowSharedKeyAccess: true } : {}) },
      });
    }
    f.calls.splice(0);
    await expect(provisionManagedBackup(f.azure, true)).rejects.toThrow();
    expect(f.calls.some((args) => args.includes('put') || args.includes('post'))).toBe(false);
  });

  it('recognizes provider-specific missing resources without masking errors on other resources', () => {
    const config = configFixture();
    const ids = resourceIds(config);
    const cases = [
      { code: 'ContainerNotFound', id: ids.container },
      { code: 'ManagementPolicyNotFound', id: `${ids.storage}/managementPolicies/default` },
      { code: 'UserErrorGenericResourceNotFound', id: ids.policy },
      { code: 'UserErrorGenericResourceNotFound', id: ids.instance },
      ...rolePlan(config, principal).map(({ id }) => ({ code: 'RoleAssignmentNotFound', id })),
    ];
    for (const { code, id } of cases) {
      const azure = new Azure(config, () => { throw new CommandFailure(code, 'az'); });
      expect(azure.optional(id, dataProtectionApi)).toBeUndefined();
      expect(() => azure.optional(ids.server, dataProtectionApi)).toThrow(code);
    }
  });

  it('dry-runs both commands without CLI/private config access and refuses an unconfirmed apply', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await setup([]);
    await refresh([]);
    await expect(setup(['--apply', '--confirm-source', 'wrong'])).rejects.toThrow(/confirm-source/);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(readBackupConfig().postgresSchema).toBe('sunset');
  });

  it('redacts command stderr/argv while retaining the provider error code', () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw { stderr: Buffer.from('ERROR: (WeeklyBackupLimit) token=secret https://example.test?sig=private SQL child-record'), status: 1 };
    });
    expect(() => command('az', ['secret-argv'])).toThrow(/WeeklyBackupLimit/);
    try { command('az', ['secret-argv']); } catch (error) {
      expect(String(error)).not.toMatch(/secret-argv|token=|sig=|child-record/);
    }
    expect(() => command('psql', [])).toThrow(/CommandError/);
    try { JSON.parse('private-record-secret'); } catch (error) {
      expect(failureMessage(error)).not.toMatch(/private-record-secret/);
    }
  });
});

describe('managed recovery provenance', () => {
  it('selects only the actual latest completed point, reports age, and rejects stale/partial/foreign points without fallback', () => {
    const config = configFixture();
    const latest = pointFixture(config);
    const older = pointFixture(config, '2026-12-07T04:00:00Z');
    expect(latestRecoveryPoint(config, [older, latest], 24, now).ageHours).toBe(1);
    expect(() => latestRecoveryPoint(config, [older], 24, now)).toThrow(/age/);
    expect(() => latestRecoveryPoint(config, [{ ...latest, properties: { ...latest.properties, recoveryPointState: 'Partial' } }, older], 336, now)).toThrow();
    expect(() => latestRecoveryPoint(config, [{ ...latest, id: '/another-source' }], 24, now)).toThrow(/source/);
    expect(() => new Azure(config, () => JSON.stringify({ value: [latest], nextLink: 'https://other.invalid' }))
      .list(`${resourceIds(config).instance}/recoveryPoints`, dataProtectionApi)).toThrow(/paginated/);
  });

  it('validates completed restore source, point, destination and warnings; generates only Restore as Files requests', () => {
    const config = configFixture();
    const job = jobFixture(config);
    expect(() => verifyRestoreJob(config, job, pointName)).not.toThrow();
    expect(() => verifyRestoreJob(config, {
      properties: { status: 'Failed', errorDetails: [{ code: 'RestoreFrequencyLimit' }] },
    }, pointName)).toThrow(/RestoreFrequencyLimit/);
    for (const changed of [
      { ...job.properties, status: 'Failed', errorDetails: [{ code: 'RestoreFrequencyLimit' }] },
      { ...job.properties, dataSourceId: '/wrong-server' },
      { ...job.properties, extendedInfo: { ...job.properties.extendedInfo, recoveryDestination: 'https://public.invalid?sig=secret' } },
      { ...job.properties, extendedInfo: { ...job.properties.extendedInfo, warningDetails: [{}] } },
    ]) expect(() => verifyRestoreJob(config, { ...job, properties: changed }, pointName)).toThrow();
    const request = restoreFilesRequest(config, pointName, 'managed-refresh-synthetic');
    expect(request.sourceResourceId).toBe(resourceIds(config).server);
    expect(request.restoreTargetInfo.targetDetails.url).toBe(resourceIds(config).containerUrl);
    expect(request.restoreTargetInfo.objectType).toBe('RestoreFilesTargetInfo');
    expect(instanceBody(config).properties.dataSourceInfo.datasourceType).toBe('Microsoft.DBforPostgreSQL/flexibleServers');
  });

  it('accepts actual v1 NULL expiry/errors/warnings and high-precision timestamps, but never nonempty provider errors', () => {
    const config = configFixture();
    const point = pointFixture(config, '2026-12-14T04:00:00.2999395Z');
    expect(latestRecoveryPoint(config, [{
      ...point, properties: { ...point.properties, expiryTime: null },
    }], 24, now).name).toBe(pointName);
    const job = jobFixture(config);
    const actualShape = {
      ...job,
      properties: {
        ...job.properties, errorDetails: null,
        startTime: '2026-12-14T04:30:00.1123614Z', endTime: '2026-12-14T04:45:00.0844497Z',
        extendedInfo: { ...job.properties.extendedInfo, warningDetails: null },
      },
    };
    expect(() => verifyRestoreJob(config, actualShape, pointName)).not.toThrow();
    expect(() => verifyRestoreJob(config, {
      ...actualShape, properties: { ...actualShape.properties, errorDetails: [{ code: 'ProviderFailure' }] },
    }, pointName)).toThrow(/ProviderFailure/);
    expect(() => verifyRestoreJob(config, {
      ...actualShape, properties: {
        ...actualShape.properties, extendedInfo: { ...actualShape.properties.extendedInfo, warningDetails: [{}] },
      },
    }, pointName)).toThrow(/no download/);
  });
});
