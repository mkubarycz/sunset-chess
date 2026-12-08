// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deployRelease, isRequestedReleaseReady, publicOriginSchema, releaseRevisionSuffix,
  verifyRuntimePublicOrigin,
} from './release-azure.js';

const { command, readConfig, guard, sleep } = vi.hoisted(() => ({
  command: vi.fn<(file: string, args: string[]) => string>(),
  readConfig: vi.fn<() => string>(),
  guard: vi.fn<() => { version: string; sha: string }>(),
  sleep: vi.fn<() => Promise<void>>(),
}));
vi.mock('node:child_process', () => ({ execFileSync: command }));
vi.mock('node:fs', () => ({ readFileSync: readConfig }));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));
vi.mock('./release-guard.js', () => ({ verifyReleaseSource: guard }));

describe('canonical deployment origin', () => {
  it('accepts custom or generated HTTPS origins and normalizes a trailing slash', () => {
    for (const origin of ['https://chess.example.test', 'https://app.example.azurecontainerapps.io']) {
      expect(verifyRuntimePublicOrigin(origin, [{ value: `${origin}/` }])).toBe(origin);
      expect(publicOriginSchema.parse(`${origin}/`)).toBe(origin);
    }
  });

  it('rejects invalid origins and missing, ambiguous, secret-referenced or mismatched runtime config', () => {
    const origin = 'https://chess.example.test';
    for (const value of [
      '', 'not-a-url', 'http://chess.example.test', '//chess.example.test',
      `${origin}/path`, `${origin}?next=1`, `${origin}#fragment`,
      'https://user:password@chess.example.test', `${origin}?`, `${origin}#`,
    ]) expect(() => verifyRuntimePublicOrigin(value, [{ value }])).toThrow();
    for (const settings of [
      undefined, null, [], [{}], [{ value: null }], [{ value: 'https://old.example.test' }],
      [{ secretRef: 'origin' }], [{ value: origin, secretRef: 'origin' }],
      [{ value: origin }, { value: origin }], [{ value: `${origin}/path` }],
    ]) expect(() => verifyRuntimePublicOrigin(origin, settings)).toThrow();
  });
});

describe('retry-safe release revisions', () => {
  it('keeps the source identity but uses a distinct Azure suffix for every workflow attempt', () => {
    const sha = 'a'.repeat(40);
    const first = releaseRevisionSuffix('1.0.0', sha, '12345', '1');
    expect(first).toContain('v1-0-0-aaaaaaaaaaaa');
    expect(releaseRevisionSuffix('1.0.0', sha, '12345', '2')).not.toBe(first);
    expect(releaseRevisionSuffix('1.0.0', sha, '12346', '1')).not.toBe(first);
    expect(() => releaseRevisionSuffix('1.0.0', sha, '', '1')).toThrow(/run ID and attempt/);
  });
});

describe('image-only release readiness', () => {
  const image = `registry.azurecr.io/sunset-chess@sha256:${'a'.repeat(64)}`;
  const name = 'sunset--v1-0-0-123456789abc';
  const containers = [{ name: 'web', image }];
  const app = {
    environmentId: '/environment', fqdn: 'example.invalid', mode: 'Single',
    publicOrigins: [{ value: 'https://chess.example.test' }],
    latestReady: name, traffic: [{ latestRevision: true, weight: 100 }], containers,
  };
  const revision = { name, properties: { active: true, healthState: 'Healthy', template: { containers } } };

  it('requires the requested digest in the active healthy latest-ready revision', () => {
    expect(isRequestedReleaseReady(app, revision, image, name)).toBe(true);
    expect(isRequestedReleaseReady(app, revision, `${image}bad`, name)).toBe(false);
    expect(isRequestedReleaseReady(app, { ...revision, name: 'old-healthy' }, image, name)).toBe(false);
    expect(isRequestedReleaseReady({ ...app, latestReady: 'old-healthy' }, revision, image, name)).toBe(false);
    expect(isRequestedReleaseReady(app, {
      ...revision, properties: { ...revision.properties, active: false },
    }, image, name)).toBe(false);
    expect(isRequestedReleaseReady(app, {
      ...revision, properties: { ...revision.properties, healthState: 'Unhealthy' },
    }, image, name)).toBe(false);
  });

  it('rejects split traffic or traffic pinned to an old revision', () => {
    expect(isRequestedReleaseReady({
      ...app, traffic: [{ latestRevision: true, weight: 50 }],
    }, revision, image, name)).toBe(false);
    expect(isRequestedReleaseReady({
      ...app, traffic: [{ revisionName: 'old-healthy', weight: 100 }],
    }, revision, image, name)).toBe(false);
    expect(isRequestedReleaseReady({ ...app, mode: 'Multiple' }, revision, image, name)).toBe(false);
  });
});

describe('image-only canonical release probe', () => {
  const argv = process.argv;
  const origin = 'https://chess.example.test';
  const sha = 'a'.repeat(40);
  const version = '1.0.0';
  const config = {
    subscriptionId: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    resourceGroup: 'synthetic-group', application: 'synthetic-app', environment: 'synthetic-env',
    registry: 'syntheticregistry', publicOrigin: origin,
  };
  const digest = `sha256:${'b'.repeat(64)}`;
  const image = `registry.azurecr.io/sunset-chess@${digest}`;
  const name = `synthetic-app--${releaseRevisionSuffix(version, sha, '42', '1')}`;
  const containers = [{ name: 'web', image }];
  const runtime = {
    environmentId: '/environment', fqdn: 'old.example.azurecontainerapps.io', mode: 'Single',
    publicOrigins: [{ value: origin, secretRef: null }],
    latestReady: name, traffic: [{ latestRevision: true, weight: 100 }], containers,
  };
  const probe = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    readConfig.mockReturnValue(JSON.stringify(config));
    guard.mockReturnValue({ version, sha });
    sleep.mockResolvedValue(undefined);
    process.argv = ['node', 'release', '--confirm-resource-group', config.resourceGroup];
    vi.stubEnv('AZURE_SUBSCRIPTION_ID', config.subscriptionId);
    vi.stubEnv('AZURE_TENANT_ID', config.tenantId);
    vi.stubEnv('GITHUB_RUN_ID', '42');
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1');
    vi.stubGlobal('fetch', probe);
    command.mockImplementation((file, args) => {
      if (file === 'docker') return '';
      const request = args.join(' ');
      if (request.startsWith('account show ')) return JSON.stringify({
        id: config.subscriptionId, tenantId: config.tenantId,
      });
      if (request.startsWith('acr show ')) return 'registry.azurecr.io';
      if (request.startsWith('containerapp env show ')) return '/environment';
      if (request.startsWith('containerapp show ')) return JSON.stringify(runtime);
      if (request.startsWith('acr repository show ')) return digest;
      if (request.startsWith('containerapp revision list ')) return JSON.stringify([{
        name, properties: { active: true, healthState: 'Healthy', template: { containers } },
      }]);
      if (request.startsWith('acr login ') || request.startsWith('containerapp update ')) return '';
      throw new Error(`Unexpected synthetic command: ${request}`);
    });
  });
  afterEach(() => {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('probes only the canonical origin and requires exact live version and full SHA', async () => {
    probe.mockResolvedValueOnce(Response.json({ ok: true, version: '0.9.9', revision: sha }))
      .mockResolvedValueOnce(Response.json({ ok: true, version, revision: sha.slice(0, 12) }))
      .mockResolvedValueOnce(Response.json({ ok: true, version, revision: sha }));
    await deployRelease();
    expect(probe).toHaveBeenCalledTimes(3);
    for (const [url, options] of probe.mock.calls) {
      expect(url).toBe(`${origin}/health`);
      expect(options).toMatchObject({ redirect: 'error' });
    }
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenLastCalledWith(JSON.stringify({
      url: origin, version, sha, image, revision: name, healthy: true,
    }));
    expect(command.mock.calls.filter(([file]) => file === 'az')
      .some(([, args]) => args.includes('postgres') || args.includes('secret'))).toBe(false);
    expect(command.mock.calls.find(([file, args]) => file === 'docker' && args[0] === 'build')?.[1])
      .toEqual(expect.arrayContaining(['--build-arg', `SOURCE_REVISION=${sha}`]));
  });

  it('rejects malformed deployment origin before any external command', async () => {
    readConfig.mockReturnValue(JSON.stringify({ ...config, publicOrigin: `${origin}/path` }));
    await expect(deployRelease()).rejects.toThrow(/publicOrigin/);
    expect(command).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it('rejects a runtime mismatch before any image build, push or update', async () => {
    readConfig.mockReturnValue(JSON.stringify({ ...config, publicOrigin: 'https://new.example.test' }));
    await expect(deployRelease()).rejects.toThrow(/matching azure.json/);
    expect(command.mock.calls.every(([file, args]) =>
      file === 'az' && args.includes('show'))).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it('fails closed if the runtime origin changes during rollout', async () => {
    const execute = command.getMockImplementation()!;
    let reads = 0;
    command.mockImplementation((file, args) => {
      if (args[0] === 'containerapp' && args[1] === 'show' && ++reads > 1) {
        return JSON.stringify({ ...runtime, publicOrigins: [{ value: 'https://old.example.test' }] });
      }
      return execute(file, args);
    });
    await expect(deployRelease()).rejects.toThrow(/matching azure.json/);
    expect(probe).not.toHaveBeenCalled();
  });
});
