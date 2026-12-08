// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { reconcileAppEgressRules } from './deploy-azure-firewall.js';
import { isRequestedReleaseReady } from './release-azure.js';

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
