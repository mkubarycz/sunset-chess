// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcileAppEgressRules } from './deploy-azure-firewall.js';
import { privateRuntimeConfigPath } from './deploy-azure-runtime-config.js';
import { isRequestedReleaseReady } from './release-azure.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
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
  it('requires its exact manual revision to be latest-ready and serving all traffic', () => {
    const image = 'registry.azurecr.io/sunset-chess:synthetic';
    const revisionName = 'sunset--manual-synthetic';
    const containers = [{ name: 'web', image }];
    const app = {
      environmentId: '/synthetic', fqdn: 'example.invalid', mode: 'Single',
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
