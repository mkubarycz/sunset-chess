import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function privateRuntimeConfigPath(path: string, buildContext: string): string {
  const context = resolve(buildContext);
  const contexts = [context, realpathSync(context)];
  const insideContext = (candidate: string) => contexts.some((directory) => {
    const fromContext = relative(directory, candidate);
    return fromContext === '' || (!isAbsolute(fromContext)
      && fromContext !== '..' && !fromContext.startsWith(`..${sep}`));
  });
  const supplied = resolve(path);
  if (insideContext(supplied)) {
    throw new Error('The initial runtime configuration must be outside the Docker build context, including its supplied path and symlink target.');
  }
  const target = realpathSync(supplied);
  if (insideContext(target)) {
    throw new Error('The initial runtime configuration must be outside the Docker build context, including its supplied path and symlink target.');
  }
  if ((statSync(target).mode & 0o077) !== 0) {
    throw new Error('The initial runtime configuration must be a private mode-600 file.');
  }
  return target;
}
