// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isRequestedReleaseReady, releaseRevisionSuffix } from './release-azure.js';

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
