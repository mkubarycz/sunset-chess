import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { verifyReleaseSource } from './release-guard.js';

const containerSchema = z.object({ name: z.string(), image: z.string() });
const originSettingSchema = z.object({
  value: z.string().nullish(), secretRef: z.string().nullish(),
});
export const publicOriginSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && (value === url.origin || value === `${url.origin}/`);
}, 'publicOrigin must be a canonical HTTPS origin without credentials, path, query, or fragment.')
  .transform((value) => new URL(value).origin);
export const releaseAppQuery = "{environmentId:properties.managedEnvironmentId,fqdn:properties.configuration.ingress.fqdn,publicOrigins:properties.template.containers[0].env[?name=='SUNSET_CHESS_PUBLIC_ORIGIN'].{value:value,secretRef:secretRef},mode:properties.configuration.activeRevisionsMode,latestReady:properties.latestReadyRevisionName,traffic:properties.configuration.ingress.traffic,containers:properties.template.containers[].{name:name,image:image}}";
export const releaseAppSchema = z.object({
  environmentId: z.string(),
  fqdn: z.string(),
  publicOrigins: z.array(originSettingSchema).nullable(),
  mode: z.string(),
  latestReady: z.string().nullable(),
  traffic: z.array(z.object({
    latestRevision: z.boolean().optional(), revisionName: z.string().optional(), weight: z.number(),
  })),
  containers: z.array(containerSchema).length(1),
});
export const revisionSchema = z.object({
  name: z.string(),
  properties: z.object({
    active: z.boolean(), healthState: z.string(),
    template: z.object({ containers: z.array(containerSchema).length(1) }),
  }),
});

export function verifyRuntimePublicOrigin(
  expected: string,
  settings: z.infer<typeof originSettingSchema>[] | null | undefined,
) {
  const origin = publicOriginSchema.parse(expected);
  if (settings?.length !== 1 || settings[0].secretRef
    || publicOriginSchema.parse(settings[0].value) !== origin) {
    throw new Error('Runtime SUNSET_CHESS_PUBLIC_ORIGIN must be one plain HTTPS origin matching azure.json publicOrigin; no configuration is changed.');
  }
  return origin;
}

export function releaseRevisionSuffix(version: string, sha: string, runId: string, attempt: string) {
  if (!/^[1-9]\d*$/.test(runId) || !/^[1-9]\d*$/.test(attempt)) {
    throw new Error('GitHub run ID and attempt are required for retry-safe release revisions.');
  }
  const suffix = `v${version.replaceAll('.', '-')}-${sha.slice(0, 12)}-${runId}-${attempt}`;
  if (suffix.length > 64) throw new Error('Version is too long for an Azure revision suffix.');
  return suffix;
}

export function isRequestedReleaseReady(
  app: z.infer<typeof releaseAppSchema>,
  revision: z.infer<typeof revisionSchema>,
  image: string,
  revisionName: string,
) {
  return app.mode === 'Single'
    && app.latestReady === revisionName
    && app.containers[0].image === image
    && revision.name === revisionName
    && revision.properties.active
    && revision.properties.healthState === 'Healthy'
    && revision.properties.template.containers[0].image === image
    && app.traffic.some((route) => route.weight === 100
      && (route.latestRevision === true || route.revisionName === revisionName));
}

export async function deployRelease() {
  const config = z.object({
    subscriptionId: z.string().uuid(), tenantId: z.string().uuid(),
    resourceGroup: z.string(), application: z.string(), environment: z.string(), registry: z.string(),
    publicOrigin: publicOriginSchema,
  }).parse(JSON.parse(readFileSync(new URL('../azure.json', import.meta.url), 'utf8')));
  const confirmIndex = process.argv.indexOf('--confirm-resource-group');
  if (confirmIndex < 0 || process.argv[confirmIndex + 1] !== config.resourceGroup) {
    throw new Error(`Pass --confirm-resource-group ${config.resourceGroup}; this command updates only the cloud image.`);
  }
  const { version, sha } = verifyReleaseSource(process.env.GITHUB_REF_NAME ?? '', process.env.GITHUB_SHA ?? '');
  if (process.env.AZURE_SUBSCRIPTION_ID !== config.subscriptionId
    || process.env.AZURE_TENANT_ID !== config.tenantId) {
    throw new Error('OIDC subscription/tenant variables must match azure.json.');
  }
  const azure = (args: string[], query?: string) => execFileSync('az', [
    ...args, '--subscription', config.subscriptionId,
    ...(query ? ['--query', query, '--output', 'tsv'] : ['--output', 'json']),
    '--only-show-errors',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const account = z.object({ id: z.string(), tenantId: z.string() })
    .parse(JSON.parse(azure(['account', 'show'])));
  if (account.id !== config.subscriptionId || account.tenantId !== config.tenantId) {
    throw new Error('Logged-in Azure account does not match the confirmed target.');
  }
  const registry = azure(['acr', 'show', '-g', config.resourceGroup, '-n', config.registry], 'loginServer');
  if (!/^[a-z0-9]+\.azurecr\.io$/.test(registry)) throw new Error('Unexpected private registry hostname.');
  const environmentId = azure([
    'containerapp', 'env', 'show', '-g', config.resourceGroup, '-n', config.environment,
  ], 'id');
  const appArgs = ['-g', config.resourceGroup, '-n', config.application];
  const readApp = () => releaseAppSchema.parse(JSON.parse(azure([
    'containerapp', 'show', ...appArgs, '--query',
    releaseAppQuery,
  ])));
  const before = readApp();
  if (before.environmentId.toLowerCase() !== environmentId.toLowerCase() || before.mode !== 'Single') {
    throw new Error('Expected the existing single-revision app in the configured environment; no configuration is changed.');
  }
  const origin = verifyRuntimePublicOrigin(config.publicOrigin, before.publicOrigins);
  const suffix = releaseRevisionSuffix(
    version, sha, process.env.GITHUB_RUN_ID ?? '', process.env.GITHUB_RUN_ATTEMPT ?? '',
  );
  const tag = `${registry}/sunset-chess:v${version}`;
  const shaTag = `${registry}/sunset-chess:sha-${sha}`;
  const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'inherit' });
  azure(['acr', 'login', '-n', config.registry]);
  docker('build', '--platform', 'linux/amd64',
    '--build-arg', `SOURCE_REVISION=${sha}`,
    '--label', `org.opencontainers.image.version=${version}`,
    '--label', `org.opencontainers.image.revision=${sha}`,
    '--tag', tag, '--tag', shaTag, '.');
  docker('push', tag);
  docker('push', shaTag);
  const digest = azure([
    'acr', 'repository', 'show', '-n', config.registry, '--image', `sunset-chess:sha-${sha}`,
  ], 'digest');
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Registry did not return an immutable image digest.');
  const image = `${registry}/sunset-chess@${digest}`;
  const revisionName = `${config.application}--${suffix}`;
  // Only the existing named container's image changes; no secrets, identities,
  // database settings, ingress configuration, or firewall resources are written.
  azure([
    'containerapp', 'update', ...appArgs, '--container-name', before.containers[0].name,
    '--image', image, '--revision-suffix', suffix, '--no-wait',
  ]);
  for (let attempt = 0; attempt < 80; attempt++) {
    const app = readApp();
    verifyRuntimePublicOrigin(origin, app.publicOrigins);
    const revisions = z.array(revisionSchema).parse(JSON.parse(azure([
      'containerapp', 'revision', 'list', ...appArgs,
      '--query', '[].{name:name,properties:{active:properties.active,healthState:properties.healthState,template:{containers:properties.template.containers[].{name:name,image:image}}}}',
    ])));
    const revision = revisions.find(({ name }) => name === revisionName);
    if (revision && isRequestedReleaseReady(app, revision, image, revisionName)) {
      try {
        const response = await fetch(`${origin}/health`, {
          signal: AbortSignal.timeout(10_000), redirect: 'error',
        });
        const body: unknown = response.ok ? await response.json() : null;
        if (response.ok && z.object({
          ok: z.literal(true), version: z.literal(version), revision: z.literal(sha),
        }).safeParse(body).success) {
          console.log(JSON.stringify({ url: origin, version, sha, image, revision: revisionName, healthy: true }));
          return;
        }
        console.log(`Waiting for exact live release health/version (HTTP ${response.status}).`);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        console.log(`Waiting for release HTTPS readiness (${error.name}).`);
      }
    } else {
      console.log('Waiting for the requested digest/revision to be healthy, active, and serving all traffic.');
    }
    await setTimeout(5000);
  }
  throw new Error(`Requested release is not verified at ${origin}; inspect Azure revisions. No automatic rollback or database change was performed.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await deployRelease();
}
