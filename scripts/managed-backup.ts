import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const dataProtectionApi = '2025-07-01';
export const storageApi = '2025-01-01';
export const postgresApi = '2024-08-01';
export const datasourceType = 'Microsoft.DBforPostgreSQL/flexibleServers';
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/);
export const backupConfigSchema = z.object({
  subscriptionId: z.string().uuid(),
  tenantId: z.string().uuid(),
  resourceGroup: name,
  postgresServer: name,
  postgresDatabase: z.literal('sunset_chess'),
  postgresSchema: z.literal('sunset'),
  clientId: z.string().uuid(),
  agentClientId: z.string().uuid(),
  managedBackup: z.object({
    location: z.literal('centralus'),
    vault: name.max(50),
    policy: name,
    instance: name,
    restoreStorageAccount: z.string().regex(/^[a-z0-9]{3,24}$/),
    restoreContainer: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).min(3).max(63),
    weeklyInterval: z.string().regex(/^R\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\/P1W$/)
      .refine((value) => Number.isFinite(Date.parse(value.split('/')[1])), 'Invalid weekly start time'),
    retentionDays: z.number().int().min(7).max(3650),
    exportRetentionDays: z.number().int().min(1).max(30),
    storagePublicNetworkAccess: z.literal('Enabled'),
    allowCrossTenantReplication: z.literal(true),
    copyScope: z.literal('FromAnyStorageAccount'),
    allowBlobPublicAccess: z.literal(false),
    allowSharedKeyAccess: z.literal(false),
  }).strict(),
}).passthrough();
export type BackupConfig = z.infer<typeof backupConfigSchema>;

export function readBackupConfig(): BackupConfig {
  return backupConfigSchema.parse(JSON.parse(readFileSync(new URL('../azure.json', import.meta.url), 'utf8')));
}

export function resourceIds(config: BackupConfig) {
  const group = `/subscriptions/${config.subscriptionId}/resourceGroups/${config.resourceGroup}`;
  const vault = `${group}/providers/Microsoft.DataProtection/backupVaults/${config.managedBackup.vault}`;
  const storage = `${group}/providers/Microsoft.Storage/storageAccounts/${config.managedBackup.restoreStorageAccount}`;
  return {
    group, vault, storage,
    server: `${group}/providers/${datasourceType}/${config.postgresServer}`,
    policy: `${vault}/backupPolicies/${config.managedBackup.policy}`,
    instance: `${vault}/backupInstances/${config.managedBackup.instance}`,
    container: `${storage}/blobServices/default/containers/${config.managedBackup.restoreContainer}`,
    containerUrl: `https://${config.managedBackup.restoreStorageAccount}.blob.core.windows.net/${config.managedBackup.restoreContainer}`,
  };
}

export const sameId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
export const recordSchema = z.record(z.string(), z.unknown());
export type JsonRecord = z.infer<typeof recordSchema>;

export function properties(value: unknown): JsonRecord {
  return recordSchema.parse(recordSchema.parse(value).properties);
}

export function assertSource(config: BackupConfig, supplied: string | undefined) {
  if (supplied !== resourceIds(config).server) {
    throw new Error(`Pass --confirm-source ${resourceIds(config).server}; no implicit Azure target is allowed.`);
  }
}

export interface CommandOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
}
export type Command = (file: string, args: string[], options?: CommandOptions) => string;

export class CommandFailure extends Error {
  constructor(readonly code: string, tool: string) {
    super(`${tool} failed (${code}); raw output was withheld because it can contain credentials or private data. Inspect the provider/job privately.`);
  }
}

export const command: Command = (file, args, options = {}) => {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30 * 60_000,
      maxBuffer: 16 * 1024 * 1024, ...options,
    }).trim();
  } catch (error) {
    const result = z.object({ stderr: z.union([z.string(), z.instanceof(Buffer)]).optional() }).safeParse(error);
    const stderr = result.success ? result.data.stderr?.toString() ?? '' : '';
    const code = file === 'az'
      ? /^ERROR:\s*\(([A-Za-z][A-Za-z0-9_.]{0,100})\)/m.exec(stderr)?.[1]
        ?? /"code"\s*:\s*"([A-Za-z][A-Za-z0-9_.]{0,100})"/.exec(stderr)?.[1]
        ?? /^ErrorCode:([A-Za-z][A-Za-z0-9_.]{0,100})\s*$/m.exec(stderr)?.[1]
        ?? 'CommandError'
      : 'CommandError';
    throw new CommandFailure(code, file);
  }
};

export function failureMessage(error: unknown) {
  if (error instanceof z.ZodError) {
    return `Contract validation failed at ${error.issues.map((issue) => `${issue.path.join('.') || 'root'} (${issue.code})`).join(', ')}; raw values withheld. No success is claimed.`;
  }
  if (error instanceof SyntaxError) return 'Invalid JSON/environment format; raw contents withheld. No success is claimed.';
  return error instanceof Error ? error.message : 'Unexpected failure; raw contents withheld. No success is claimed.';
}

export class Azure {
  constructor(readonly config: BackupConfig, readonly run: Command = command) {}

  cli(args: string[], format: 'json' | 'none' = 'json') {
    return this.run('az', [
      ...args, '--subscription', this.config.subscriptionId, '--only-show-errors', '--output', format,
    ]);
  }

  authenticate() {
    const account = z.object({
      id: z.string(), tenantId: z.string(), user: z.object({ type: z.literal('user') }),
    }).parse(JSON.parse(this.cli(['account', 'show'])));
    if (!sameId(account.id, this.config.subscriptionId) || !sameId(account.tenantId, this.config.tenantId)) {
      throw new Error('Azure subscription/tenant differs from azure.json. Use your approved delegated user login.');
    }
  }

  rest(method: 'get' | 'put' | 'post', id: string, api: string, body?: unknown): unknown {
    if (!id.startsWith(`${resourceIds(this.config).group}/`)
      && id !== `/subscriptions/${this.config.subscriptionId}/providers/Microsoft.DataProtection`) {
      throw new Error('Refusing an ARM request outside the configured resource group/provider.');
    }
    return JSON.parse(this.cli([
      'rest', '--method', method, '--url', `https://management.azure.com${id}?api-version=${api}`,
      ...(body === undefined ? [] : ['--body', JSON.stringify(body)]),
    ]) || 'null');
  }

  optional(id: string, api: string): unknown | undefined {
    try {
      return this.rest('get', id, api);
    } catch (error) {
      if (error instanceof CommandFailure) {
        const ids = resourceIds(this.config);
        const knownMissingResource = ['ResourceNotFound', 'ParentResourceNotFound'].includes(error.code)
          || (error.code === 'ContainerNotFound' && sameId(id, ids.container))
          || (error.code === 'ManagementPolicyNotFound' && sameId(id, `${ids.storage}/managementPolicies/default`))
          || (error.code === 'UserErrorGenericResourceNotFound'
            && [ids.policy, ids.instance].some((expected) => sameId(id, expected)))
          || (error.code === 'RoleAssignmentNotFound' && [ids.server, ids.group, ids.storage].some((scope) => {
            const prefix = `${scope}/providers/Microsoft.Authorization/roleAssignments/`;
            return id.toLowerCase().startsWith(prefix.toLowerCase())
              && z.string().uuid().safeParse(id.slice(prefix.length)).success;
          }));
        if (knownMissingResource) return undefined;
      }
      throw error;
    }
  }

  list(id: string, api: string): unknown[] {
    const page = z.object({ value: z.array(z.unknown()), nextLink: z.string().nullish() })
      .parse(this.rest('get', id, api));
    if (page.nextLink) throw new Error('Provider response is paginated; refusing an incomplete recovery-point selection.');
    return page.value;
  }
}

export function verifyServer(config: BackupConfig, value: unknown) {
  const server = z.object({
    id: z.string(), location: z.string(),
    properties: z.object({
      version: z.literal('16'), state: z.literal('Ready'),
      storage: z.object({ storageSizeGB: z.number().positive().max(1024), type: z.literal('Premium_LRS') }),
      replica: z.object({ role: z.enum(['Primary', 'None']) }),
    }),
  }).parse(value);
  if (!sameId(server.id, resourceIds(config).server)
    || server.location.replace(/\s+/g, '').toLowerCase() !== config.managedBackup.location) {
    throw new Error('Managed backup source ID/region does not match the confirmed PG16 primary server.');
  }
}

export function ownershipTags(config: BackupConfig) {
  return { managedBy: 'sunset-chess-managed-backup-v1', sourceServer: resourceIds(config).server };
}

export function assertOwned(config: BackupConfig, id: string, value: unknown) {
  const resource = z.object({
    id: z.string(), tags: z.object({ managedBy: z.string(), sourceServer: z.string() }),
  }).parse(value);
  const tags = ownershipTags(config);
  if (!sameId(resource.id, id) || resource.tags.managedBy !== tags.managedBy
    || !sameId(resource.tags.sourceServer, tags.sourceServer)) {
    throw new Error('Existing resource ownership differs; refusing adoption, replacement or deletion.');
  }
}

export function policyBody(config: BackupConfig) {
  return {
    properties: {
      objectType: 'BackupPolicy', datasourceTypes: [datasourceType],
      policyRules: [{
        name: 'Weekly', objectType: 'AzureBackupRule',
        backupParameters: { objectType: 'AzureBackupParams', backupType: 'Full' },
        dataStore: { objectType: 'DataStoreInfoBase', dataStoreType: 'VaultStore' },
        trigger: {
          objectType: 'ScheduleBasedTriggerContext',
          schedule: { timeZone: 'UTC', repeatingTimeIntervals: [config.managedBackup.weeklyInterval] },
          taggingCriteria: [{
            isDefault: true, taggingPriority: 99, tagInfo: { id: 'Default_', tagName: 'Default' },
          }],
        },
      }, {
        name: 'Default', objectType: 'AzureRetentionRule', isDefault: true,
        lifecycles: [{
          sourceDataStore: { objectType: 'DataStoreInfoBase', dataStoreType: 'VaultStore' },
          deleteAfter: { objectType: 'AbsoluteDeleteOption', duration: `P${config.managedBackup.retentionDays}D` },
        }],
      }],
    },
  };
}

export function instanceBody(config: BackupConfig) {
  const ids = resourceIds(config);
  return {
    tags: ownershipTags(config),
    properties: {
      objectType: 'BackupInstance', friendlyName: config.postgresServer,
      dataSourceInfo: {
        objectType: 'Datasource', resourceID: ids.server, resourceName: config.postgresServer,
        resourceType: datasourceType, resourceUri: ids.server,
        resourceLocation: config.managedBackup.location, datasourceType,
      },
      policyInfo: { policyId: ids.policy },
      identityDetails: { useSystemAssignedIdentity: true },
      validationType: 'DeepValidation',
    },
  };
}

export function exportLifecycleBody(config: BackupConfig) {
  return {
    properties: {
      policy: {
        rules: [{
          name: 'expire-managed-restore-exports', enabled: true, type: 'Lifecycle',
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: [`${config.managedBackup.restoreContainer}/`] },
            actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: config.managedBackup.exportRetentionDays } } },
          },
        }],
      },
    },
  };
}

function lifecycleNeedsUpgrade(config: BackupConfig, value: unknown) {
  const desired = exportLifecycleBody(config);
  const actual = properties(value).policy;
  if (isDeepStrictEqual(actual, desired.properties.policy)) return false;
  const legacy = structuredClone(desired);
  legacy.properties.policy.rules[0].definition.filters.prefixMatch = [`${config.managedBackup.restoreContainer}/managed-refresh-`];
  if (isDeepStrictEqual(actual, legacy.properties.policy)) return true;
  throw new Error('Unknown managed export lifecycle drift; only the exact old prefix filter may be upgraded.');
}

export function infrastructurePlan(config: BackupConfig) {
  const backup = config.managedBackup;
  const ids = resourceIds(config);
  const tags = ownershipTags(config);
  return [
    {
      id: ids.vault, api: dataProtectionApi,
      body: {
        location: backup.location, tags, identity: { type: 'SystemAssigned' },
        properties: { storageSettings: [{ datastoreType: 'VaultStore', type: 'LocallyRedundant' }] },
      },
    },
    {
      id: ids.storage, api: storageApi,
      body: {
        location: backup.location, tags, kind: 'StorageV2', sku: { name: 'Standard_LRS' },
        properties: {
          accessTier: 'Hot', minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true,
          allowBlobPublicAccess: backup.allowBlobPublicAccess,
          allowSharedKeyAccess: backup.allowSharedKeyAccess, defaultToOAuthAuthentication: true,
          allowCrossTenantReplication: backup.allowCrossTenantReplication,
          publicNetworkAccess: backup.storagePublicNetworkAccess,
          networkAcls: { defaultAction: 'Allow', bypass: 'None', ipRules: [], virtualNetworkRules: [] },
          // Omitting allowedCopyScope means From any storage account, required by FLEX Restore as Files.
        },
      },
    },
    {
      id: ids.container, api: storageApi,
      body: { properties: { publicAccess: 'None', metadata: { managedby: tags.managedBy } } },
    },
    {
      id: `${ids.storage}/managementPolicies/default`, api: storageApi,
      body: exportLifecycleBody(config),
    },
    { id: ids.policy, api: dataProtectionApi, body: policyBody(config) },
  ];
}

export const roles = {
  ltr: 'c088a766-074b-43ba-90d4-1fb21feae531',
  reader: 'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe',
};

export function rolePlan(config: BackupConfig, principalId: string) {
  z.string().uuid().parse(principalId);
  const ids = resourceIds(config);
  return [[ids.server, roles.ltr], [ids.group, roles.reader], [ids.storage, roles.blobContributor]]
    .map(([scope, role]) => {
      const hash = createHash('sha256').update(`${scope.toLowerCase()}/${role}/${principalId}`).digest('hex');
      const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
      return {
        id: `${scope}/providers/Microsoft.Authorization/roleAssignments/${uuid}`,
        api: '2022-04-01',
        body: {
          properties: {
            principalId, principalType: 'ServicePrincipal',
            roleDefinitionId: `/subscriptions/${config.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role}`,
            description: 'Sunset Chess managed backup vault only; no application identity or operator grants.',
          },
        },
      };
    });
}

function assertMatches(expected: unknown, actual: unknown) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) throw new Error('Managed resource drift; refusing an automatic update.');
    expected.forEach((value, index) => assertMatches(value, actual[index]));
  } else if (expected !== null && typeof expected === 'object') {
    const record = recordSchema.parse(actual);
    for (const [key, value] of Object.entries(expected)) assertMatches(value, record[key]);
  } else if (expected !== actual) {
    throw new Error('Managed resource drift; refusing an automatic update.');
  }
}

export function verifyStorage(config: BackupConfig, value: unknown) {
  assertOwned(config, resourceIds(config).storage, value);
  const expected = infrastructurePlan(config)[1].body;
  assertMatches(expected, value);
  const copyScope = properties(value).allowedCopyScope;
  if (copyScope !== undefined && copyScope !== null && copyScope !== '') {
    throw new Error('Restore storage copy scope must be From any storage account.');
  }
}

export async function provisionManagedBackup(
  azure: Azure, approveVaultRoles: boolean, pause = setTimeout,
) {
  if (!approveVaultRoles) throw new Error('Explicit --approve-vault-role-assignments is required; only the new vault MSI receives the three documented scopes.');
  const config = azure.config;
  const ids = resourceIds(config);
  azure.authenticate();
  verifyServer(config, azure.rest('get', ids.server, postgresApi));
  const provider = z.object({ registrationState: z.literal('Registered') }).safeParse(azure.rest(
    'get', `/subscriptions/${config.subscriptionId}/providers/Microsoft.DataProtection`, '2021-04-01',
  ));
  if (!provider.success) throw new Error('Microsoft.DataProtection must be Registered by the Commander; no implicit provider registration.');

  const ensure = async (item: ReturnType<typeof infrastructurePlan>[number], owned: boolean) => {
    const existing = azure.optional(item.id, item.api);
    if (existing !== undefined) {
      if (owned) assertOwned(config, item.id, existing);
      if (item.id === `${ids.storage}/managementPolicies/default` && lifecycleNeedsUpgrade(config, existing)) {
        verifyStorage(config, azure.rest('get', ids.storage, storageApi));
        assertMatches(infrastructurePlan(config)[2].body, azure.rest('get', ids.container, storageApi));
      } else {
        assertMatches(item.body, existing);
        if (item.id === ids.storage) verifyStorage(config, existing);
        return existing;
      }
    }
    azure.rest('put', item.id, item.api, item.body);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const current = azure.optional(item.id, item.api);
      if (current !== undefined) {
        const state = properties(current).provisioningState;
        if (state === 'Failed' || state === 'Canceled') throw new Error('Managed resource provisioning failed; inspect the Azure resource privately.');
        if (state === undefined || state === 'Succeeded') {
          assertMatches(item.body, current);
          if (owned) assertOwned(config, item.id, current);
          return current;
        }
      }
      await pause(5000);
    }
    throw new Error('Managed resource readiness timed out; no backup/protection success is claimed.');
  };
  // Preflight every existing named resource before creating anything.
  for (const item of infrastructurePlan(config)) {
    const existing = azure.optional(item.id, item.api);
    if (existing !== undefined) {
      if ([ids.vault, ids.storage].includes(item.id)) assertOwned(config, item.id, existing);
      if (item.id === `${ids.storage}/managementPolicies/default`) lifecycleNeedsUpgrade(config, existing);
      else assertMatches(item.body, existing);
      if (item.id === ids.storage) verifyStorage(config, existing);
    }
  }
  const existingInstance = azure.optional(ids.instance, dataProtectionApi);
  if (existingInstance !== undefined) {
    assertOwned(config, ids.instance, existingInstance);
    verifyInstance(config, existingInstance);
  }
  let vault: unknown;
  for (const item of infrastructurePlan(config)) {
    const resource = await ensure(item, [ids.vault, ids.storage].includes(item.id));
    if (item.id === ids.vault) vault = resource;
  }
  const principalId = z.object({ identity: z.object({ principalId: z.string().uuid() }) }).parse(vault).identity.principalId;
  for (const item of rolePlan(config, principalId)) {
    const existing = azure.optional(item.id, item.api);
    if (existing !== undefined) assertMatches(item.body.properties, properties(existing));
    else azure.rest('put', item.id, item.api, item.body);
  }
  if (existingInstance === undefined) {
    azure.rest('post', `${ids.vault}/validateForBackup`, dataProtectionApi, {
      backupInstance: instanceBody(config).properties,
    });
    azure.rest('put', ids.instance, dataProtectionApi, instanceBody(config));
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const current = azure.optional(ids.instance, dataProtectionApi);
    if (current === undefined) {
      await pause(5000);
      continue;
    }
    const state = properties(current).currentProtectionState;
    if (state === 'ProtectionConfigured') {
      verifyInstance(config, current);
      return { vault: ids.vault, principalId, instance: ids.instance, protection: state, expectedDatabaseInclusion: 'NOT YET VERIFIED' };
    }
    if (!['ConfiguringProtection', 'UpdatingProtection'].includes(String(state))) {
      throw new Error(`Managed protection is not configured (${safeCode(state)}); inspect its provider error. Database inclusion is unverified.`);
    }
    await pause(5000);
  }
  throw new Error('Managed protection readiness timed out; inspect Azure before retrying.');
}

export function verifyInstance(config: BackupConfig, value: unknown) {
  const current = properties(value);
  if (current.currentProtectionState !== 'ProtectionConfigured') {
    const error = z.object({ code: z.string().optional() }).safeParse(current.protectionErrorDetails);
    throw new Error(`Managed protection is ${safeCode(current.currentProtectionState)} (${error.success ? safeCode(error.data.code) : 'NoErrorCode'}); no local refresh.`);
  }
  const instance = z.object({
    id: z.string(),
    properties: z.object({
      dataSourceInfo: z.object({ resourceID: z.string(), datasourceType: z.literal(datasourceType) }),
      policyInfo: z.object({ policyId: z.string() }),
      identityDetails: z.object({ useSystemAssignedIdentity: z.literal(true), userAssignedIdentityArmUrl: z.string().nullish() }).nullish(),
      currentProtectionState: z.literal('ProtectionConfigured'),
    }),
  }).parse(value);
  const ids = resourceIds(config);
  if (!sameId(instance.id, ids.instance)
    || !sameId(instance.properties.dataSourceInfo.resourceID, ids.server)
    || !sameId(instance.properties.policyInfo.policyId, ids.policy)
    || instance.properties.identityDetails?.userAssignedIdentityArmUrl) {
    throw new Error('Managed protection source/policy/identity does not match azure.json.');
  }
}

export function safeCode(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,100}$/.test(value) ? value : 'UnrecognizedProviderState';
}

export function latestRecoveryPoint(config: BackupConfig, points: unknown[], maxAgeHours: number, now = Date.now()) {
  const parsed = points.map((value) => z.object({
    id: z.string(), name: z.string(),
    properties: z.object({
      objectType: z.literal('AzureBackupDiscreteRecoveryPoint'),
      recoveryPointTime: z.iso.datetime({ offset: true }),
      recoveryPointState: z.literal('Completed'), recoveryPointType: z.literal('Full'),
      expiryTime: z.iso.datetime({ offset: true }).nullish(),
    }),
  }).parse(value));
  parsed.sort((a, b) => Date.parse(b.properties.recoveryPointTime) - Date.parse(a.properties.recoveryPointTime));
  const latest = parsed[0];
  if (!latest || !/^[a-zA-Z0-9_-]+$/.test(latest.name)
    || !sameId(latest.id, `${resourceIds(config).instance}/recoveryPoints/${latest.name}`)) {
    throw new Error('No complete recovery point with the expected source identity; no stale fallback.');
  }
  const ageHours = (now - Date.parse(latest.properties.recoveryPointTime)) / 3_600_000;
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || ageHours < 0 || ageHours > maxAgeHours
    || (latest.properties.expiryTime && Date.parse(latest.properties.expiryTime) <= now)) {
    throw new Error(`Latest snapshot age ${ageHours.toFixed(2)} hours exceeds the explicit limit or is invalid/expired; no stale fallback.`);
  }
  return { ...latest, ageHours };
}

export function verifyRestoreJob(config: BackupConfig, value: unknown, pointId: string) {
  const summary = z.object({
    properties: z.object({
      status: z.string(),
      errorDetails: z.array(z.object({ code: z.string().optional() })).nullish(),
      extendedInfo: z.object({ warningDetails: z.array(z.unknown()).nullish() }).nullish(),
    }),
  }).parse(value).properties;
  if (summary.status !== 'Completed' || summary.errorDetails?.length || summary.extendedInfo?.warningDetails?.length) {
    throw new Error(`Managed restore job ${safeCode(summary.status)} (${summary.errorDetails?.map((e) => safeCode(e.code)).join(',') || 'NoErrorCode'}); no download or local switch.`);
  }
  const job = z.object({
    id: z.string(),
    properties: z.object({
      status: z.string(), operationCategory: z.literal('Restore'),
      dataSourceId: z.string(), backupInstanceId: z.string(),
      errorDetails: z.array(z.object({ code: z.string().optional() })).nullish(),
      extendedInfo: z.object({
        recoveryDestination: z.string(),
        sourceRecoverPoint: z.object({ recoveryPointID: z.string() }),
        warningDetails: z.array(z.unknown()).nullish(),
      }),
    }),
  }).parse(value);
  const p = job.properties;
  const ids = resourceIds(config);
  if (!sameId(p.dataSourceId, ids.server) || !sameId(p.backupInstanceId, ids.instance)
    || p.extendedInfo.sourceRecoverPoint.recoveryPointID !== pointId
    || p.extendedInfo.recoveryDestination !== ids.containerUrl) {
    throw new Error('Restore job source/recovery point/destination is not the selected private export. Validate the first actual FLEX job shape; do not infer missing fields.');
  }
}

export function restoreFilesRequest(config: BackupConfig, recoveryPointId: string, filePrefix: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(recoveryPointId) || !/^managed-refresh-[a-zA-Z0-9-]+$/.test(filePrefix)) {
    throw new Error('Invalid managed recovery point or export prefix.');
  }
  return {
    objectType: 'AzureBackupRecoveryPointBasedRestoreRequest', recoveryPointId,
    sourceDataStoreType: 'VaultStore', sourceResourceId: resourceIds(config).server,
    restoreTargetInfo: {
      objectType: 'RestoreFilesTargetInfo', recoveryOption: 'FailIfExists',
      restoreLocation: config.managedBackup.location,
      targetDetails: {
        filePrefix, restoreTargetLocationType: 'AzureBlobs', url: resourceIds(config).containerUrl,
      },
    },
  };
}
