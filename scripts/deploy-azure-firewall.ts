interface FirewallRule {
  name: string;
  startIpAddress: string;
  endIpAddress: string;
}

interface FirewallResource {
  type: string;
  apiVersion: string;
  name: string;
  properties: { startIpAddress: string; endIpAddress: string };
}

export function reconcileAppEgressRules(
  server: string,
  addresses: readonly string[],
  existing: readonly FirewallRule[],
  actions: { apply: (rules: FirewallResource[]) => void; remove: (name: string) => void },
): void {
  if (!addresses.length) throw new Error('Refusing to reconcile an empty application egress allowlist.');
  const desired = addresses.map((address, index) => ({
    name: `sunset-app-egress-${index + 1}`,
    startIpAddress: address,
    endIpAddress: address,
  }));
  const desiredNames = new Set(desired.map(({ name }) => name));
  const changes = desired.filter((rule) => !existing.some((current) =>
    current.name === rule.name
    && current.startIpAddress === rule.startIpAddress
    && current.endIpAddress === rule.endIpAddress));
  if (changes.length) {
    actions.apply(changes.map(({ name, startIpAddress, endIpAddress }) => ({
      type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
      apiVersion: '2024-08-01',
      name: `${server}/${name}`,
      properties: { startIpAddress, endIpAddress },
    })));
  }
  for (const { name } of existing) {
    if (/^sunset-app-egress-[1-9]\d*$/.test(name) && !desiredNames.has(name)) actions.remove(name);
  }
}
