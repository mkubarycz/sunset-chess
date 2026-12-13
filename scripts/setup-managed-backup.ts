import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertSource, Azure, failureMessage, infrastructurePlan, instanceBody, provisionManagedBackup,
  readBackupConfig, resourceIds, restoreFilesRequest, roles,
} from './managed-backup.js';

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args, options: {
      apply: { type: 'boolean', default: false },
      'confirm-source': { type: 'string' },
      'approve-vault-role-assignments': { type: 'boolean', default: false },
      'restore-request': { type: 'string' },
      'export-prefix': { type: 'string' },
    }, strict: true, allowPositionals: false,
  });
  const config = readBackupConfig();
  if (values['restore-request']) {
    if (values.apply) throw new Error('Restore request generation is offline only; Commander validates/submits it separately.');
    console.log(JSON.stringify(restoreFilesRequest(config, values['restore-request'], values['export-prefix'] ?? ''), null, 2));
    return;
  }
  if (!values.apply) {
    console.log(JSON.stringify({
      dryRun: true, source: resourceIds(config).server, resources: infrastructurePlan(config),
      protection: instanceBody(config), vaultOnlyRoles: roles,
      warning: 'Paid managed v1 weekly backups. Restore as Files uses an authenticated PUBLIC storage endpoint. Every local refresh still requires native source/format validation and a full isolated restore.',
    }, null, 2));
    return;
  }
  assertSource(config, values['confirm-source']);
  const result = await provisionManagedBackup(new Azure(config), values['approve-vault-role-assignments']);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(failureMessage(error));
    process.exitCode = 1;
  });
}
