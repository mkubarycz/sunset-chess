import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { reconcileAppEgressRules } from './deploy-azure-firewall.js';
import { privateRuntimeConfigPath } from './deploy-azure-runtime-config.js';
import { isRequestedReleaseReady, releaseAppSchema, revisionSchema } from './release-azure.js';

const config = z.object({
  subscriptionId: z.string().uuid(),
  tenantId: z.string().uuid(),
  resourceGroup: z.string().min(1),
  application: z.string().min(1),
  environment: z.string().min(1),
  registry: z.string().min(1),
  postgresServer: z.string().min(1),
}).parse(JSON.parse(readFileSync(new URL('../azure.json', import.meta.url), 'utf8')));
const args = process.argv.slice(2);
const argument = (name: string) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
if (argument('--confirm-resource-group') !== config.resourceGroup) {
  throw new Error(`Pass --confirm-resource-group ${config.resourceGroup}; no local deployment is performed.`);
}
const buildContext = resolve(import.meta.dirname, '..');
const suppliedRuntimePath = argument('--runtime-config');
const runtimePath = suppliedRuntimePath ? privateRuntimeConfigPath(suppliedRuntimePath, buildContext) : undefined;

function azure(
  command: string[],
  query?: string,
  format: 'tsv' | 'json' | 'none' = query ? 'tsv' : 'none',
): string {
  return execFileSync('az', [
    ...command, '--subscription', config.subscriptionId,
    ...(query ? ['--query', query] : []), '--output', format,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

const tenant = azure(['account', 'show'], 'tenantId');
if (tenant !== config.tenantId) throw new Error('Azure subscription tenant does not match azure.json.');
const environmentId = azure([
  'containerapp', 'env', 'show', '-g', config.resourceGroup, '-n', config.environment,
], 'id');
const domain = azure([
  'containerapp', 'env', 'show', '-g', config.resourceGroup, '-n', config.environment,
], 'properties.defaultDomain');
const origin = `https://${config.application}.${domain}`;
const registry = azure(['acr', 'show', '-g', config.resourceGroup, '-n', config.registry], 'loginServer');
const tag = new Date().toISOString().replaceAll(/[-:.]/g, '').toLowerCase();
const revisionSuffix = `manual-${tag}`;
const revisionName = `${config.application}--${revisionSuffix}`;
const existingImage = argument('--image');
if (existingImage && !existingImage.startsWith(`${registry}/sunset-chess:`)) {
  throw new Error('An existing image must belong to this deployment registry and repository.');
}
const image = existingImage ?? `${registry}/sunset-chess:${tag}`;
const runtimeSchema = z.object({
  name: z.string(),
  properties: z.object({
    managedEnvironmentId: z.string(),
    configuration: z.object({
      ingress: z.object({ external: z.literal(true), allowInsecure: z.literal(false) }).passthrough(),
    }).passthrough(),
    template: z.object({
      containers: z.array(z.object({ image: z.string() }).passthrough()).min(1),
      revisionSuffix: z.string().optional(),
    }).passthrough(),
  }).passthrough(),
}).passthrough();
let initialRuntime: z.infer<typeof runtimeSchema> | undefined;
if (runtimePath) {
  initialRuntime = runtimeSchema.parse(JSON.parse(readFileSync(runtimePath, 'utf8')));
  if (initialRuntime.name !== config.application
    || initialRuntime.properties.managedEnvironmentId.toLowerCase() !== environmentId.toLowerCase()) {
    throw new Error('Initial runtime configuration targets another application or environment.');
  }
}

console.log(`Deploying ${image} to ${origin}; subscription ${config.subscriptionId}.`);
if (!existingImage) {
  execFileSync('az', [
    'acr', 'build', '--subscription', config.subscriptionId, '--registry', config.registry,
    '--platform', 'linux/amd64', '--image', `sunset-chess:${tag}`, '--file', 'Dockerfile', '.',
  ], { cwd: buildContext, stdio: 'inherit' });
}

if (initialRuntime) {
  initialRuntime.properties.template.containers[0].image = image;
  initialRuntime.properties.template.revisionSuffix = revisionSuffix;
  const directory = mkdtempSync(join(tmpdir(), 'sunset-azure-deployment-'));
  const path = join(directory, 'runtime.json');
  try {
    writeFileSync(path, JSON.stringify(initialRuntime), { mode: 0o600, flag: 'wx' });
    azure([
      'containerapp', 'create', '-g', config.resourceGroup, '-n', config.application,
      '--yaml', path, '--no-wait',
    ]);
  } finally {
    rmSync(path, { force: true });
    rmdirSync(directory);
  }
} else {
  const current = z.object({ environmentId: z.string(), mode: z.string() }).parse(JSON.parse(azure([
    'containerapp', 'show', '-g', config.resourceGroup, '-n', config.application,
  ], '{environmentId:properties.managedEnvironmentId,mode:properties.configuration.activeRevisionsMode}', 'json')));
  if (current.environmentId.toLowerCase() !== environmentId.toLowerCase()) {
    throw new Error('Existing application belongs to another environment.');
  }
  if (current.mode !== 'Single') throw new Error('Manual recovery requires the existing single-revision app.');
  azure([
    'containerapp', 'update', '-g', config.resourceGroup, '-n', config.application,
    '--image', image, '--revision-suffix', revisionSuffix, '--no-wait',
  ]);
}

let addresses: string[] = [];
for (let attempt = 0; attempt < 30 && !addresses.length; attempt += 1) {
  const text = azure([
    'containerapp', 'show', '-g', config.resourceGroup, '-n', config.application,
  ], 'properties.outboundIpAddresses');
  addresses = text.split(/\s+/).filter(Boolean);
  if (!addresses.length) await setTimeout(3000);
}
if (!addresses.length || addresses.some((address) => isIP(address) !== 4 || address === '0.0.0.0')) {
  throw new Error('No valid application egress IP allowlist was returned; database access remains restricted.');
}
const existingRules = z.array(z.object({
  name: z.string(), startIpAddress: z.string(), endIpAddress: z.string(),
})).parse(JSON.parse(azure([
  'postgres', 'flexible-server', 'firewall-rule', 'list',
  '-g', config.resourceGroup, '-n', config.postgresServer,
], undefined, 'json')));
reconcileAppEgressRules(config.postgresServer, addresses, existingRules, {
  apply: (firewallChanges) => {
    console.log(`Applying ${firewallChanges.length} changed egress rules (${addresses.length} allowed IPs).`);
    const firewallDirectory = mkdtempSync(join(tmpdir(), 'sunset-azure-firewall-'));
    const firewallPath = join(firewallDirectory, 'firewall.json');
    try {
      writeFileSync(firewallPath, JSON.stringify({
        $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
        contentVersion: '1.0.0.0',
        resources: firewallChanges,
      }), { mode: 0o600, flag: 'wx' });
      azure([
        'deployment', 'group', 'create', '-g', config.resourceGroup,
        '--name', 'sunset-chess-egress', '--mode', 'Incremental', '--template-file', firewallPath,
      ]);
    } finally {
      rmSync(firewallPath, { force: true });
      rmdirSync(firewallDirectory);
    }
  },
  remove: (name) => {
    console.log(`Removing obsolete application egress rule ${name}.`);
    azure([
      'postgres', 'flexible-server', 'firewall-rule', 'delete',
      '-g', config.resourceGroup, '-n', config.postgresServer, '--rule-name', name, '--yes',
    ]);
  },
});

for (let attempt = 0; attempt < 80; attempt += 1) {
  const app = releaseAppSchema.parse(JSON.parse(azure([
    'containerapp', 'show', '-g', config.resourceGroup, '-n', config.application,
  ], '{environmentId:properties.managedEnvironmentId,fqdn:properties.configuration.ingress.fqdn,mode:properties.configuration.activeRevisionsMode,latestReady:properties.latestReadyRevisionName,traffic:properties.configuration.ingress.traffic,containers:properties.template.containers[].{name:name,image:image}}', 'json')));
  const revisions = z.array(revisionSchema).parse(JSON.parse(azure([
    'containerapp', 'revision', 'list', '-g', config.resourceGroup, '-n', config.application,
  ], undefined, 'json')));
  const ready = revisions.find((revision) => isRequestedReleaseReady(app, revision, image, revisionName));
  if (!ready) {
    console.log('Waiting for the requested image/revision to be active, healthy, latest-ready, and serving all traffic.');
    await setTimeout(5000);
    continue;
  }
  try {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(10_000) });
    const body: unknown = response.ok ? await response.json() : null;
    if (response.ok && z.object({ ok: z.literal(true) }).safeParse(body).success) {
      console.log(JSON.stringify({ url: origin, healthy: true, image, revision: ready.name }));
      process.exit(0);
    }
    console.log(`Waiting for application health (HTTP ${response.status}).`);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.log(`Waiting for HTTPS readiness (${error.name}).`);
  }
  await setTimeout(5000);
}
throw new Error(`Deployment is not healthy at ${origin}; inspect the new Azure revision before retrying.`);
