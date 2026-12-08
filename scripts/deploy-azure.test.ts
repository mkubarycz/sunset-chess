// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcileAppEgressRules } from './deploy-azure-firewall.js';
import { privateRuntimeConfigPath } from './deploy-azure-runtime-config.js';
import { isRequestedReleaseReady } from './release-azure.js';

const command = vi.hoisted(() => vi.fn<(file: string, args: string[]) => string>());
vi.mock('node:child_process', () => ({ execFileSync: command }));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

const directories: string[] = [];
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

function runtimeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sunset-runtime-context-test-'));
  directories.push(root);
  const context = join(root, 'context');
  const outside = join(root, 'outside');
  const sibling = `${context}-private`;
  for (const directory of [context, outside, sibling]) mkdirSync(directory);
  const inside = join(context, 'runtime.json');
  const external = join(outside, 'runtime.json');
  const prefixSibling = join(sibling, 'runtime.json');
  for (const path of [inside, external, prefixSibling]) {
    writeFileSync(path, '{"synthetic":true}', { mode: 0o600 });
  }
  return { root, context, inside, outside, external, prefixSibling };
}

describe('manual runtime configuration build-context guard', () => {
  it('rejects even a mode-600 file supplied inside the context', () => {
    const { inside, context } = runtimeFixture();
    expect(() => privateRuntimeConfigPath(inside, context)).toThrow(/outside the Docker build context/);
    expect(() => privateRuntimeConfigPath(context, context)).toThrow(/outside the Docker build context/);
  });

  it('rejects an outside symlink whose target is inside the context', () => {
    const { inside, context, outside } = runtimeFixture();
    const link = join(outside, 'inside-link.json');
    symlinkSync(inside, link);
    expect(() => privateRuntimeConfigPath(link, context)).toThrow(/outside the Docker build context/);
  });

  it('rejects a supplied path inside the context even when its symlink target is outside', () => {
    const { external, context } = runtimeFixture();
    const link = join(context, 'outside-link.json');
    symlinkSync(external, link);
    expect(() => privateRuntimeConfigPath(link, context)).toThrow(/outside the Docker build context/);
  });

  it('accepts private external files, including a prefix-sibling directory', () => {
    const { external, prefixSibling, context } = runtimeFixture();
    for (const path of [external, prefixSibling]) {
      expect(privateRuntimeConfigPath(path, context)).toBe(realpathSync(path));
    }
  });

  it('preserves safe external symlinks', () => {
    const { external, outside, context } = runtimeFixture();
    const link = join(outside, 'external-link.json');
    symlinkSync(external, link);
    expect(privateRuntimeConfigPath(link, context)).toBe(realpathSync(external));
  });

  it('checks both the supplied and real locations of a symlinked context', () => {
    const { root, context, external, inside } = runtimeFixture();
    const alias = join(root, 'context-alias');
    symlinkSync(context, alias, 'dir');
    symlinkSync(external, join(context, 'external-link.json'));
    expect(() => privateRuntimeConfigPath(join(alias, 'external-link.json'), alias))
      .toThrow(/outside the Docker build context/);
    expect(() => privateRuntimeConfigPath(inside, alias)).toThrow(/outside the Docker build context/);
  });

  it('still rejects an external configuration with nonprivate permissions', () => {
    const { external, context } = runtimeFixture();
    chmodSync(external, 0o644);
    expect(() => privateRuntimeConfigPath(external, context)).toThrow(/private mode-600/);
  });

  it('rejects an inside configuration before any Azure query or build command', async () => {
    vi.resetModules();
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error('Unexpected external command'); });
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({
      subscriptionId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      resourceGroup: 'synthetic-group', application: 'synthetic-app', environment: 'synthetic-env',
      publicOrigin: 'https://chess.example.test',
      registry: 'syntheticregistry', postgresServer: 'synthetic-postgres',
    }));
    const context = resolve(import.meta.dirname, '..');
    const directory = mkdtempSync(join(context, '.runtime-context-test-'));
    directories.push(directory);
    const path = join(directory, 'runtime.json');
    writeFileSync(path, '{"synthetic":true}', { mode: 0o600 });
    process.argv = ['node', 'scripts/deploy-azure.ts',
      '--confirm-resource-group', 'synthetic-group', '--runtime-config', relative(process.cwd(), path)];
    await expect(import('./deploy-azure.js')).rejects.toThrow(/outside the Docker build context/);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});

const rule = (name: string, address = '192.0.2.1') => ({
  name, startIpAddress: address, endIpAddress: address,
});
const existing = [
  rule('sunset-app-egress-1'),
  rule('sunset-app-egress-2', '192.0.2.20'),
  rule('sunset-app-egress-3', '192.0.2.3'),
  ...['office', 'local-refresh-123', 'sunset-app-egress-03', 'sunset-app-egress-0',
    'sunset-app-egress-3-custom'].map((name) => rule(name)),
];

describe('manual Azure deployment firewall reconciliation', () => {
  it('applies changed desired rules before pruning only obsolete exact helper-owned names', () => {
    const calls: string[] = [];
    const apply = vi.fn(() => { calls.push('apply'); });
    const remove = vi.fn((name: string) => { calls.push(`remove:${name}`); });
    reconcileAppEgressRules('synthetic-server', ['192.0.2.1', '192.0.2.2'], existing, { apply, remove });
    expect(apply).toHaveBeenCalledExactlyOnceWith([{
      type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
      apiVersion: '2024-08-01',
      name: 'synthetic-server/sunset-app-egress-2',
      properties: { startIpAddress: '192.0.2.2', endIpAddress: '192.0.2.2' },
    }]);
    expect(remove).toHaveBeenCalledExactlyOnceWith('sunset-app-egress-3');
    expect(calls).toEqual(['apply', 'remove:sunset-app-egress-3']);
  });

  it('does not delete any rule if applying the desired rules fails', () => {
    const remove = vi.fn();
    expect(() => reconcileAppEgressRules('synthetic-server', ['192.0.2.2'], existing, {
      apply: () => { throw new Error('Synthetic ARM failure'); }, remove,
    })).toThrow('Synthetic ARM failure');
    expect(remove).not.toHaveBeenCalled();
  });

  it('prunes obsolete names when desired rules are already applied, but refuses an empty allowlist', () => {
    const apply = vi.fn();
    const remove = vi.fn();
    reconcileAppEgressRules('synthetic-server', ['192.0.2.1'], existing, { apply, remove });
    expect(apply).not.toHaveBeenCalled();
    expect(remove.mock.calls).toEqual([['sunset-app-egress-2'], ['sunset-app-egress-3']]);
    remove.mockClear();
    expect(() => reconcileAppEgressRules('synthetic-server', [], existing, { apply, remove }))
      .toThrow(/empty.*allowlist/);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('manual Azure recovery readiness', () => {
  it('preserves nullable ARM environment fields through initial runtime preflight and create payload', async () => {
    vi.resetModules();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const config = {
      subscriptionId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      resourceGroup: 'synthetic-group', application: 'synthetic-app', environment: 'synthetic-env',
      registry: 'syntheticregistry', postgresServer: 'synthetic-postgres',
      publicOrigin: 'https://chess.example.test',
    };
    const runtime = {
      name: config.application,
      properties: {
        managedEnvironmentId: '/synthetic',
        configuration: { ingress: { external: true, allowInsecure: false, targetPort: 4175 } },
        template: {
          containers: [{
            name: 'web', image: 'registry.azurecr.io/sunset-chess:old',
            env: [
              { name: 'SUNSET_CHESS_PUBLIC_ORIGIN', value: config.publicOrigin, secretRef: null },
              { name: 'ENTRA_CLIENT_SECRET', value: null, secretRef: 'synthetic-secret' },
            ],
          }],
        },
      },
    };
    const { external } = runtimeFixture();
    writeFileSync(external, JSON.stringify(runtime), { mode: 0o600 });
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(readFileSync).mockImplementation((path, options) => {
      if (path instanceof URL && path.pathname.endsWith('/azure.json')) return JSON.stringify(config);
      if (path === realpathSync(external)) return actualFs.readFileSync(path, options);
      throw new Error('Unexpected configuration file read');
    });
    const image = 'registry.azurecr.io/sunset-chess:synthetic';
    const stop = new Error('Synthetic stop after capturing create payload');
    const payloads: unknown[] = [];
    command.mockImplementation((_file, args) => {
      const request = args.join(' ');
      if (request.startsWith('account show ')) return config.tenantId;
      if (request.startsWith('containerapp env show ')) return '/synthetic';
      if (request.startsWith('acr show ')) return 'registry.azurecr.io';
      if (request.startsWith('containerapp create ')) {
        const path = args[args.indexOf('--yaml') + 1];
        payloads.push(JSON.parse(actualFs.readFileSync(path, 'utf8')));
        throw stop;
      }
      throw new Error(`Unexpected synthetic command: ${request}`);
    });
    process.argv = ['node', 'scripts/deploy-azure.ts',
      '--confirm-resource-group', config.resourceGroup, '--runtime-config', external, '--image', image];
    await expect(import('./deploy-azure.js')).rejects.toBe(stop);
    expect(payloads).toEqual([{
      ...runtime,
      properties: {
        ...runtime.properties,
        template: {
          containers: [{ ...runtime.properties.template.containers[0], image }],
          revisionSuffix: expect.stringMatching(/^manual-\d{8}t\d{9}z$/),
        },
      },
    }]);
  });

  it('rejects a runtime origin mismatch before building or changing the app or firewall', async () => {
    vi.resetModules();
    const config = {
      subscriptionId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      resourceGroup: 'synthetic-group', application: 'synthetic-app', environment: 'synthetic-env',
      registry: 'syntheticregistry', postgresServer: 'synthetic-postgres',
      publicOrigin: 'https://chess.example.test',
    };
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(config));
    command.mockImplementation((_file, args) => {
      const request = args.join(' ');
      if (request.startsWith('account show ')) return config.tenantId;
      if (request.startsWith('containerapp env show ')) return '/synthetic';
      if (request.startsWith('acr show ')) return 'registry.azurecr.io';
      if (request.startsWith('containerapp show ')) return JSON.stringify({
        environmentId: '/synthetic', fqdn: 'old.example.azurecontainerapps.io', mode: 'Single',
        latestReady: 'old', traffic: [{ latestRevision: true, weight: 100 }],
        containers: [{ name: 'web', image: 'registry.azurecr.io/sunset-chess:synthetic' }],
        publicOrigins: [{ value: 'https://old.example.test' }],
      });
      throw new Error(`Unexpected synthetic command: ${request}`);
    });
    process.argv = ['node', 'scripts/deploy-azure.ts',
      '--confirm-resource-group', config.resourceGroup];
    await expect(import('./deploy-azure.js')).rejects.toThrow(/matching azure.json/);
    expect(command.mock.calls.every(([file, args]) => file === 'az' && args.includes('show'))).toBe(true);
  });

  it('requires its exact manual revision to be latest-ready and serving all traffic', () => {
    const image = 'registry.azurecr.io/sunset-chess:synthetic';
    const revisionName = 'sunset--manual-synthetic';
    const containers = [{ name: 'web', image }];
    const app = {
      environmentId: '/synthetic', fqdn: 'example.invalid', mode: 'Single',
      publicOrigins: [{ value: 'https://chess.example.test' }],
      latestReady: revisionName, containers, traffic: [{ revisionName, weight: 100 }],
    };
    const revision = {
      name: revisionName, properties: { active: true, healthState: 'Healthy', template: { containers } },
    };
    expect(isRequestedReleaseReady(app, revision, image, revisionName)).toBe(true);
    for (const traffic of [
      [{ revisionName, weight: 0 }, { revisionName: 'old', weight: 100 }],
      [{ revisionName, weight: 50 }, { revisionName: 'old', weight: 50 }],
      [{ revisionName: 'old', weight: 100 }],
    ]) expect(isRequestedReleaseReady({ ...app, traffic }, revision, image, revisionName)).toBe(false);
    expect(isRequestedReleaseReady({ ...app, latestReady: 'old' }, revision, image, revisionName)).toBe(false);
    expect(isRequestedReleaseReady({ ...app, mode: 'Multiple' }, revision, image, revisionName)).toBe(false);
    expect(isRequestedReleaseReady(app, revision, `${image}-old`, revisionName)).toBe(false);
    expect(isRequestedReleaseReady(app, revision, image, 'sunset--manual-another')).toBe(false);
  });
});
