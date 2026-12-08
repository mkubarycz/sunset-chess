import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export function verifyReleaseSource(tag: string, expectedSha: string, cwd = process.cwd()) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Release tag must be stable semver vMAJOR.MINOR.PATCH without leading zeros.');
  }
  if (!/^[a-f0-9]{40}$/.test(expectedSha)) throw new Error('An exact release commit SHA is required.');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const sha = git('rev-parse', 'HEAD');
  if (sha !== expectedSha || git('rev-parse', `${tag}^{commit}`) !== sha) {
    throw new Error('Checked-out commit, release tag, and event SHA must match.');
  }
  const { version } = z.object({ version: z.string() })
    .parse(JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8')));
  const lock = z.object({
    version: z.string(),
    packages: z.object({ '': z.object({ version: z.string() }) }),
  }).parse(JSON.parse(readFileSync(resolve(cwd, 'package-lock.json'), 'utf8')));
  if (tag !== `v${version}` || lock.version !== version || lock.packages[''].version !== version) {
    throw new Error('Release tag, package.json, and package-lock.json versions must match.');
  }
  if (git('status', '--porcelain', '--untracked-files=normal')) {
    throw new Error('Release builds require a clean worktree with no unreviewed source files.');
  }
  try {
    git('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main');
  } catch {
    throw new Error('Tagged commit is not on fetched origin/main; merge the reviewed PR first.');
  }
  return { version, sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const release = verifyReleaseSource(process.env.GITHUB_REF_NAME ?? '', process.env.GITHUB_SHA ?? '');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${release.version}\nsha=${release.sha}\n`);
  }
  console.log(JSON.stringify(release));
}
