import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';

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
const existingImage = argument('--image');
if (existingImage && !existingImage.startsWith(`${registry}/sunset-chess:`)) {
  throw new Error('An existing image must belong to this deployment registry and repository.');
}
const image = existingImage ?? `${registry}/sunset-chess:${tag}`;
const runtimePath = argument('--runtime-config');
const runtimeSchema = z.object({
  name: z.string(),
  properties: z.object({
    managedEnvironmentId: z.string(),
    configuration: z.object({
      ingress: z.object({ external: z.literal(true), allowInsecure: z.literal(false) }).passthrough(),
    }).passthrough(),
    template: z.object({
      containers: z.array(z.object({ image: z.string() }).passthrough()).min(1),
    }).passthrough(),
  }).passthrough(),
}).passthrough();
let initialRuntime: z.infer<typeof runtimeSchema> | undefined;
if (runtimePath) {
  if ((statSync(runtimePath).mode & 0o077) !== 0) {
    throw new Error('The initial runtime configuration must be a private mode-600 file.');
  }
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
  ], { cwd: resolve(import.meta.dirname, '..'), stdio: 'inherit' });
}

if (initialRuntime) {
  initialRuntime.properties.template.containers[0].image = image;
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
  const currentEnvironment = azure([
    'containerapp', 'show', '-g', config.resourceGroup, '-n', config.application,
  ], 'properties.managedEnvironmentId');
  if (currentEnvironment.toLowerCase() !== environmentId.toLowerCase()) {
    throw new Error('Existing application belongs to another environment.');
  }
  azure([
    'containerapp', 'update', '-g', config.resourceGroup, '-n', config.application,
    '--image', image, '--no-wait',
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
const firewallChanges = addresses.map((address, index) => ({
  type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
  apiVersion: '2024-08-01',
  name: `${config.postgresServer}/sunset-app-egress-${index + 1}`,
  properties: { startIpAddress: address, endIpAddress: address },
})).filter((rule, index) => !existingRules.some((existing) =>
  existing.name === `sunset-app-egress-${index + 1}`
  && existing.startIpAddress === rule.properties.startIpAddress
  && existing.endIpAddress === rule.properties.endIpAddress));
console.log(`Applying ${firewallChanges.length} changed egress rules (${addresses.length} allowed IPs).`);
if (firewallChanges.length) {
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
}

for (let attempt = 0; attempt < 80; attempt += 1) {
  const revisions = z.array(z.object({
    name: z.string(),
    properties: z.object({
      active: z.boolean(),
      healthState: z.string(),
      template: z.object({ containers: z.array(z.object({ image: z.string() })) }),
    }),
  })).parse(JSON.parse(azure([
    'containerapp', 'revision', 'list', '-g', config.resourceGroup, '-n', config.application,
  ], undefined, 'json')));
  const ready = revisions.find(({ properties }) => properties.active
    && properties.healthState === 'Healthy'
    && properties.template.containers.some((container) => container.image === image));
  if (!ready) {
    console.log('Waiting for the requested image revision to become active and healthy.');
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
