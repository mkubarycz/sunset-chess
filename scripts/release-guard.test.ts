// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyReleaseSource } from './release-guard.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'sunset-release-guard-'));
  directories.push(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.invalid');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({
    version: '1.0.0', packages: { '': { version: '1.0.0' } },
  }));
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Synthetic release');
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', sha);
  git('tag', 'v1.0.0');
  return { cwd, git, sha };
}

describe('release source guard', () => {
  it('accepts a matching tag on main, including an ancestor of its current tip', () => {
    const { cwd, git, sha } = fixture();
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'Later main');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
    git('switch', '--quiet', '--detach', sha);
    expect(verifyReleaseSource('v1.0.0', sha, cwd)).toEqual({ version: '1.0.0', sha });
  });

  it.each(['1.0.0', 'v01.0.0', 'v1.0', 'v1.0.0-rc.1', 'v1.0.0\nbad'])('rejects malformed or nonstable tag %s', (tag) => {
    const { cwd, sha } = fixture();
    expect(() => verifyReleaseSource(tag, sha, cwd)).toThrow(/stable semver/);
  });

  it('rejects a package version mismatch', () => {
    const { cwd, sha } = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '1.0.1' }));
    expect(() => verifyReleaseSource('v1.0.0', sha, cwd)).toThrow(/versions must match/);
  });

  it('rejects a stale lockfile', () => {
    const { cwd, sha } = fixture();
    writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({
      version: '1.0.0', packages: { '': { version: '1.4.0' } },
    }));
    expect(() => verifyReleaseSource('v1.0.0', sha, cwd)).toThrow(/versions must match/);
  });

  it('rejects off-main tags', () => {
    const { cwd, git } = fixture();
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'Unreviewed topic');
    const sha = git('rev-parse', 'HEAD');
    git('tag', '--force', 'v1.0.0', sha);
    expect(() => verifyReleaseSource('v1.0.0', sha, cwd)).toThrow(/not on fetched origin\/main/);
  });

  it('rejects tracked edits even when release versions still match', () => {
    const { cwd, sha } = fixture();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '1.0.0' }) + '\n');
    expect(() => verifyReleaseSource('v1.0.0', sha, cwd)).toThrow(/clean worktree/);
  });

  it('rejects untracked source from the Docker build context', () => {
    const { cwd, sha } = fixture();
    writeFileSync(join(cwd, 'unreviewed.ts'), 'export const unreviewed = true;\n');
    expect(() => verifyReleaseSource('v1.0.0', sha, cwd)).toThrow(/clean worktree/);
  });

  it('rejects a checkout or tag that differs from the event SHA', () => {
    const { cwd } = fixture();
    expect(() => verifyReleaseSource('v1.0.0', 'a'.repeat(40), cwd)).toThrow(/must match/);
  });
});
