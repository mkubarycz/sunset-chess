# Managed backup and explicitly requested private local refresh

This is the guarded path for a requested or confirmed-assignment latest Azure
snapshot for private local development, manual testing, or investigation.
It is **not** permission for unrelated cloud access, use in CI/automated tests,
publish screenshots/records, upload archives, or copy cloud authentication
secrets. Agents must obtain the specific request and confirmed target first.
The Commander coordinates the real-data operation; coding workers never open
archives or child records as part of routine release implementation.

Never use SQLite on 4176/4175, its backup helper, original worktrees, images, or
volumes for cloud refresh. Never overwrite an existing local database: back it
up, verify it, and obtain separate confirmation first. Prefer a new isolated
database/volume every time, verify completely, **then** switch local config.

## Managed v1 path: deployment, service export, one local command

The user-approved path is Azure Backup manages snapshots, **Restore as Files**
copies one snapshot to authenticated Blob storage, and one local command
downloads/verifies/restores the selected database. This is v1 GA **logical**
PostgreSQL Flexible Server protection, not v2 preview physical Restore as Server.
No custom Container Apps job, PostgreSQL client firewall opening, NAT, VNet,
borrowed app identity, or app-only operator access is part of this path.

The Commander owns real provisioning, role grants, BackupNow, Restore as Files,
first-output validation, local data operations, and app restart/manual QA.
Workers validate tooling using mocked CLI responses and synthetic fixtures only.
Do not read private runtime configs, child records, cloud dumps, or app secrets
while implementing these tools. CI must never run their `--apply` modes.

### 1. Review and provision the managed resources

Use the already approved **own delegated human** Azure CLI login, Node 22.13+,
and the confirmed subscription/tenant in [azure.json](../azure.json). Setup
checks the account type/tenant/subscription and source server ID, PG16, Ready
state, Central US region, primary/non-replica status, and supported Premium SSD
v1 storage at most 1 TB. It does not read rows, change database ownership,
provision a database server, or install CLI extensions. The Commander separately
registers `Microsoft.DataProtection` if needed; already `Registered` is a no-op.

```bash
npm run setup:managed-backup
SOURCE=$(node -e 'const c=require("./azure.json"); process.stdout.write(`/subscriptions/${c.subscriptionId}/resourceGroups/${c.resourceGroup}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${c.postgresServer}`)')
# Only the Commander, after reviewing the printed target/resources/paid plan:
npm run setup:managed-backup -- --apply --confirm-source "$SOURCE" \
  --approve-vault-role-assignments
```

Default execution is an **offline dry-run**, without Azure calls or private
config access. Apply provisions only:

| Resource | Versioned configuration / guard |
| --- | --- |
| Backup vault | `sunset-chess-backup-central`, `centralus`, LRS vault storage, new system-assigned identity |
| v1 policy | `postgres-weekly-v1`, Sunday 04:00 UTC, every `P1W`, full backup, default retention `P35D` |
| Restore account | `sunsetchessrestore202612`, `Standard_LRS`, StorageV2, HTTPS only, TLS 1.2 minimum |
| Restore container | `managed-exports`, anonymous access `None` |
| Export cleanup | 7 days after last modification, block blobs under the entire dedicated `managed-exports/` container prefix |
| Protection instance | Existing configured PostgreSQL **server** (all eligible databases), configured policy and vault system identity, deep validation |

The storage account deliberately has a **public HTTPS network endpoint** and
`networkAcls.defaultAction=Allow`, `allowCrossTenantReplication=true`, and
`allowedCopyScope` **unset** ("From any storage account"). Those settings permit
the managed cross-tenant copy documented for Flexible Server Restore as Files.
They do **not** make blobs anonymous: `allowBlobPublicAccess=false`, container
`publicAccess=None`, and `allowSharedKeyAccess=false`.
`defaultToOAuthAuthentication=true` favors Entra authorization. Do not describe
this as private-endpoint storage. All files remain access-controlled private
data, and the account receives no website credentials.

**Real integration verified on 2026-12-12:** the Commander confirmed protection
setup/idempotent rerun, managed backup completion, and successful Restore as
Files into this **shared-key-disabled** account. Entra/ETag-pinned download of
the expected database produced a PG16 native archive; a full disposable PG16
restore and constraint validation also passed. The guarded local refresh,
access-record preservation, atomic config switch, and healthy local restart
were then verified; authenticated visual QA remains pending. Keep keys disabled;
never publish blobs, change egress, or add an automatic fallback.

Setup explicitly grants only these documented permissions to the **vault MSI**:

| Role | Exact scope |
| --- | --- |
| PostgreSQL Flexible Server Long Term Retention Backup Role (`c088a766-074b-43ba-90d4-1fb21feae531`) | Source flexible server |
| Reader (`acdd72a7-3385-48ef-bd42-f606fba81ae7`) | Source resource group |
| Storage Blob Data Contributor (`ba92f5b4-2d11-453d-a403-e96b0029c9fe`) | Target restore storage account |

It does not grant the operator/app/CI identity new permissions. The operator
needs already approved resource-read/backup-management permissions, and a
separately approved **Storage Blob Data Reader** grant for downloads (prefer
the dedicated container scope). Management-plane Owner alone does not imply
Blob data access. The Commander handles operator grants, not the worker or
refresh command. RBAC propagation errors are surfaced; wait/retry explicitly.

Vault/account tags bind ownership to the source ARM ID and
`managedBy=sunset-chess-managed-backup-v1`. Children must exactly match their
versioned settings under those owned parents (policies do not support tags in
the pinned API). Setup preflights existing named resources before any writes,
refuses adoption/configuration drift, uses deterministic role assignment IDs,
and performs no writes on an unchanged successful rerun. One narrowly allowed
upgrade changes the exact old lifecycle filter
`managed-exports/managed-refresh-` to `managed-exports/`: actual v1 output is
at the container root and ignores the requested file prefix, so the old rule
expired no real exports. Upgrade requires the entire known old policy body,
unchanged retention, owned/source-bound storage, matching security and dedicated
container settings. Unknown policy fields/rules, security or source drift are
refused before writes. Do not put unrelated files in this dedicated container;
all its managed database/companion export blobs share the 7-day staging retention.
Setup never deletes resources, downgrades vault security, or overwrites unknown
existing settings.
If creation partially fails, inspect the reported resources and retry only
after resolving the exact error; no protection success is claimed prematurely.

This is a separately guarded **infrastructure setup**, not `deploy:azure`.
Normal reviewed main-tag releases remain image-only, with their existing OIDC
permissions and retained managed resources. Do not widen release permissions,
substitute a manual deploy for release validation, redeploy the website, or
change release policy for this feature.

### 2. Managed service exports the latest snapshot

1. In the configured vault, verify `ProtectionConfigured`, then use **Backup
   now** or wait for the weekly schedule. Track the real backup job and recovery
   point. A configured instance does not prove any database was included.
2. Select the actual latest completed/full recovery point and note its UTC
   snapshot time. Use FLEX **Restore as Files**, the dedicated account/container,
   a new request prefix such as `managed-refresh-20261214-001`, and
   **FailIfExists**. Do not restore to a cloud server or overwrite anything.
   The v1 service was verified to **ignore this prefix for output naming**;
   never use it to identify files or scope retention.
   The command below can print the documented REST request body offline:

   ```bash
   npm --silent run setup:managed-backup -- \
     --restore-request <recovery-point-name> \
     --export-prefix managed-refresh-20261214-001
   ```

   The pinned REST endpoint for Commander submission is
   `POST <backup-instance-ARM-ID>/restore?api-version=2025-07-01`.
   The generated body uses the Flexible Server ARM source, `VaultStore`,
   `RestoreFilesTargetInfo`, `AzureBlobs`, and the configured container URL.
   Use the portal's **Validate** or the API's `validateRestore` before submission.
   For API `2025-07-01`, validation wraps the generated restore body as
   `{ "restoreRequestObject": <restore-body> }`; `/restore` receives the raw
   recovery-point-based body, not that envelope. Both request shapes were
   verified against the actual managed service. Then
   track the provider operation **and** the resulting restore job to completion.
   Do not assume HTTP 202 is job success.
3. Verify that **`sunset_chess` is present**, not merely another database or
   companion scripts. Azure excludes databases owned by `azuresu` and
   `azure_pg_admin`. The first managed export included the expected database;
   every subsequent refresh still verifies its own archive provenance.
   Missing `sunset_chess` is a blocker; no ownership changes are authorized.
4. Inspect the actual output metadata/layout, not child records. Microsoft's
   FLEX page documents a per-database `.sql` file, plus Roles, Tablespace and
   Schema companion files, but directs `pg_restore`. A suffix is not a format.
   Actual v1 files use **root-level**
   **`<canonical-lowercase-UUID>_database_sunset_chess.sql`**, not a client-prefix
   folder or a bare `sunset_chess.sql`. The verified file starts with **`PGDMP`**;
   PG16 `pg_restore --list` reports `dbname: sunset_chess`, PG16 source/dumper,
   schema `sunset`, and the expected domain/migration tables. The command checks
   those facts for every download, not just the first export.
5. The local command validates the actual API response fields against its strict
   contract: restore job `status=Completed` (no errors/warnings), exact source
   server/backup instance IDs, `extendedInfo.sourceRecoverPoint.recoveryPointID`
   matching the selected recovery-point name, and
   `extendedInfo.recoveryDestination` equal to the configured container URL.
   Blob `lastModified` must fall **inside that exact job's start/end window**.
   Legitimate NULL recovery-point `expiryTime`, job `errorDetails`, and
   `warningDetails` mean absent, not failure; nonempty errors/warnings still
   block refresh. Unexpected/missing binding metadata or changed layout requires
   an evidence-backed change, not guessed directory or filename adapters.

The verified managed format is supported. Plain SQL, tar, or directory-format
output remains deliberately unsupported and stops before local storage/config
switching; do not execute archive-provided scripts/eval or rename a file to
bypass validation. Roles/Schema/Tablespace companion scripts and other database
files coexist in the container but are never downloaded/executed by refresh.

### 3. Run the guarded local command

Required tools: already installed Azure CLI, Docker, and native **PG16 `psql`
and `pg_restore`** on PATH. On the confirmed Mac, use the already installed
`/opt/homebrew/opt/libpq@16/bin`; no runtime installation occurs.
The default app config is the current verified worktree root's **`.env`**.
That exact file may remain under Documents as the existing development
standard, but only if canonical/no symlinks, current-user-owned mode 600,
Git-ignored and untracked. Its `.env.managed-refresh-<uuid>` atomic temporary
copy must also be ignored/untracked before any credentials are written.
Arbitrary worktree credential files, nested env files, tracked `.env` files,
and shared-Documents alternatives are not allowed by this exception.
An explicit `--local-env <absolute-private-file>` outside all worktrees,
Documents and synced folders is also supported.

**The exception applies only to the existing local app config and ignored
atomic replacement, never archives/reports/rollback envs.** Those stay private
outside every worktree/build context and shared/synced Documents.
The command neither loads env into a shell nor copies production app credentials.
Native PG tools receive local passwords via environment, never argv/logs;
SQL is repository-generated, not a shell archive.

**Operational sequence: stop the selected local web app, refresh, then start a
fresh process loading the replaced env file.** Commander stops only the web app
on 4180 before `--apply`, and keeps it stopped until refresh finishes. Do not
stop the old PostgreSQL container or either protected legacy SQLite instance.
On success, use `node --env-file=.env dist-server/index.js` (or the same explicit
external env path); do not resume an old process with its previous environment
or use Compose to reconnect to its separate internal database.

**Accepted development-only limitation: no automatic write quiescence.** The
helper neither stops the web app nor enforces that it stays stopped. Its access
and env comparison checks remain, but they cannot prevent an approval,
revocation or demotion made after the final access read from being lost during
cutover. The operator stop/refresh/fresh-start sequence reduces that risk; it
is not a proven technical fix or an atomic write barrier. This limitation is
accepted for the disposable development copy, not for production operations.
Local Entra settings/configured owner remain preserved, and production access
records are never imported.

```bash
npm run refresh:local
# Offline dry-run above. After export, with the selected local web app stopped:
PATH="/opt/homebrew/opt/libpq@16/bin:$PATH" \
  npm run refresh:local -- --apply --latest --confirm-source "$SOURCE" \
  --max-snapshot-age-hours 168
# Optional: --local-env <absolute-private-file> --port <explicit-free-port>
```

This mode performs no cloud mutation: it explicitly selects the **latest**
completed/full recovery point, discovers restore jobs in the configured vault,
reads their details, and selects the newest completed same-source/instance/
point/container export. No opaque job/blob GUID lookup or filename argument is
required. It lists blob **metadata**, selects exactly one canonical database
blob inside that job's exact window, then re-reads/pins its ETag, length, type,
name and modification time. Companion files/other databases are ignored.

In-progress/unknown-state source restores, overlapping job windows, tied or
multiple database candidates, missing metadata, changed ETags, and missing/stale
exports fail closed. A newer failed/warning export is reported rather than
quietly falling back to an older successful job. Paginated/incomplete ARM
listings are refused, not treated as a complete candidate set; Blob CLI
listing explicitly requests all metadata with `--num-results '*'`.

The command reports UTC snapshot time and actual age before download. The
explicit age limit is mandatory; 168 hours above is an operator choice, not a
freshness promise or hidden default. If the latest point lacks a completed
file export, it stops with the managed **Restore as Files** prerequisite.
It intentionally does not trigger BackupNow or an automatic cloud restore.
The Commander exports the latest point through the managed service and reruns
the same local command; no stale-file, directory, direct-PG/firewall or custom-job
fallback exists. Azure's once-daily restore guidance may block that operation.

The command:

- Checks own Entra user, configured tenant/subscription/source/protection,
  account security, private container, restore job and blob metadata. Downloads
  only that exact trusted account/container/blob using `--auth-mode login`,
  pins its ETag, validates transfer content/length, and computes SHA-256.
- Uses mode-700 directories/mode-600 files under
  `~/.local/share/sunset-chess/backups/managed-refresh/refresh-<uuid>/`,
  outside worktrees/build contexts and shared Documents. It rejects symlink
  paths. No archive is uploaded, bind-mounted from Documents, or exposed to CI.
- Checks PGDMP/native TOC provenance and filters production
  `access_requests` **data** from the restore list. Every `TABLE sunset` entry
  must have a supported identifier and match a known table; quoted, malformed,
  punctuation-bearing or unknown names fail before restore and require review.
  Only schema `sunset` is restored; roles/ACL/security labels,
  subscriptions/publications and tablespaces are not imported.
- Creates a NEW UUID-named `postgres:16` container and labeled volume. Binds only
  `127.0.0.1:55433` (or an explicit free port 55434-65535), never 55432/5432 or
  4175/4176/4180. No old container/volume is stopped, migrated or mounted.
  Restoring/migrating uses a new **non-superuser** local database owner.
- Performs a full single-transaction `pg_restore --exit-on-error`, then runs the
  existing repository migrations **only against that new local database**.
  Verifies domain table counts remain unchanged, expected migration versions,
  validated constraints, and zero production authority rows.
- Reads access identities/roles **only from the previous loopback local DB**,
  preserving pending, approved, denied, and revoked decisions, including
  Microsoft personal-account GUIDs.
  Imports them after migrations, and compares them exactly. Retains the local
  Entra audience/secrets, owner, browser alias, allowlist, and unrelated settings.
  A local owner configuration is not replaced by production approval records.
- Writes a private verification report and SHA-256 manifest, preserves
  `previous-app.env` for rollback, rechecks the old local access snapshot
  immediately before the atomic rename, and refuses a detected concurrent
  approval, denial, revocation, or role change. This comparison does not enforce
  write quiescence; the development-only race described above remains.
  The env-content concurrency check remains and
  is repeated after the approval query. Only then does it atomically switch
  **DATABASE_URL and `PGSCHEMA=sunset`**.

For subsequent refreshes, select a new unused port with `--port` (for example,
`--port 55434`); the previous database remains intact for rollback. A newer
snapshot needs its own completed managed **Restore as Files** export before the
command can select it; no older export is substituted.
  `TEST_DATABASE_URL` must remain a distinct loopback **55432/postgres**
  synthetic connection, and local app host/origin must remain loopback:4180.

On provider, archive, schema, native restore, migration, constraint, approval,
or config-preservation failure: **no switch, no success claim**. Raw command
output is withheld because it may include secrets/private rows; the error code
and failed stage remain visible for private provider inspection. Partial
downloads are deleted, only this attempt's labeled helper is removed, and new
failed volumes are retained for explicit review/cleanup (not reused).
Cleanup failures are errors too. After a host crash/forced termination, inspect
only that attempt's private directory, UUID helper/label/volume and pending
`.env.managed-refresh-<uuid>` (or external env equivalent) before retrying.

On success the new container/volume deliberately persist for private manual
development. **No app service is restarted automatically.** Commander verifies
the selected app URL after an authorized restart; this tool does not prove the
production website healthy or deploy an image. Keep the old DB and
`previous-app.env` for rollback. To roll back, restore only the explicitly
selected private app config, then restart only the selected app; no database
restore/overwrite is needed. Stop/remove the exact new UUID helper/volume only
when no app uses it and explicit retention approval exists.

The refreshed `127.0.0.1:55433` connection is for a **host-run** Node app. The
default Compose web service still uses its internal `postgres` hostname and
does not switch with this private file. The Commander must separately verify
and stop only the selected development **web app** before refresh, then after
successful cutover start a fresh built host app using the same verified local env file:
`node --env-file=.env dist-server/index.js` (or its explicit external path).
Do not stop the old PostgreSQL container or either legacy SQLite instance, and
do not use `compose up` as a shortcut that silently reconnects to the old DB.

### Frequency, fees, and retention

- v1 permits **weekly scheduled** full backups only. More than one scheduled
  backup per week fails after the first. The tutorial documents BackupNow, but
  repeated on-demand frequency is not guaranteed; surface provider rejection,
  not a fabricated fresh snapshot or implicit stale fallback.
- Microsoft recommends one restore per day; multiple daily restores may fail.
  Retrying exports to chase freshness may therefore be blocked.
- v1 backs up all eligible server databases, user data at most 1 TB, primary
  servers only, no Premium SSD v2/replicas/elastic clusters, no archive tier.
  Rows with BYTEA over 500 MB are unsupported.
- Charges include protected instances in **250-GB units**, vault storage by
  size/redundancy, and restore-staging storage/operations/downloads. A reliable
  Flexible Server-specific quote is not established; generic PostgreSQL
  single-server retail meters are not a price promise.
- Versioned defaults retain vault snapshots 35 days and exported block blobs
  7 days. Local verified archives/reports/rollback envs/new volumes have **no
  automatic pruning**. Retain them only as approved, outside all worktrees;
  cleanup targets exact named files and the one labeled volume, never broad
  directories/wildcards or any existing development/SQLite storage.

### Primary implementation contracts

Reviewed against Microsoft's Flexible Server v1 documentation and pinned public
ARM schemas, not Single Server examples as a workload proxy:

- [FLEX overview/permissions/fees](https://learn.microsoft.com/en-us/azure/backup/backup-azure-database-postgresql-flex-overview)
- [FLEX support matrix/owner exclusions/frequency](https://learn.microsoft.com/en-us/azure/backup/backup-azure-database-postgresql-flex-support-matrix)
- [FLEX weekly policy](https://learn.microsoft.com/en-us/azure/backup/backup-azure-database-postgresql-flex)
- [FLEX BackupNow tutorial](https://learn.microsoft.com/en-us/azure/backup/tutorial-create-first-backup-azure-database-postgresql-flex)
- [FLEX Restore as Files, storage requirements/output](https://learn.microsoft.com/en-us/azure/backup/restore-azure-database-postgresql-flex)
- [Azure's FLEX protection quickstart](https://github.com/Azure/azure-quickstart-templates/blob/master/quickstarts/microsoft.dataprotection/backup-create-postgresqlflex-enable-protection/main.bicep)
  supplies source/identity/role structure; its old hourly schedule is **not**
  copied because current v1 docs restrict scheduled backups to weekly.
- [Data Protection 2025-07-01 API schema](https://github.com/Azure/azure-rest-api-specs/blob/main/specification/dataprotection/resource-manager/Microsoft.DataProtection/DataProtection/stable/2025-07-01/dataprotection.json),
  including `ValidateForBackupRequest.backupInstance`, `Datasource.resourceID`,
  recovery point state/time, `JobExtendedInfo.sourceRecoverPoint`, and
  `RestoreFilesTargetInfo`; [official restore request example](https://github.com/Azure/azure-rest-api-specs/blob/main/specification/dataprotection/resource-manager/Microsoft.DataProtection/DataProtection/stable/2025-07-01/examples/BackupInstanceOperations/TriggerRestoreAsFiles.json).
- [Storage 2025-01-01](https://learn.microsoft.com/en-us/azure/templates/microsoft.storage/2025-01-01/storageaccounts)
  and [role assignment 2022-04-01](https://learn.microsoft.com/en-us/rest/api/authorization/role-assignments/create?view=rest-authorization-2022-04-01).

## Manual alternative: direct native backup with separately approved firewall

The remaining procedure is a deliberately manual alternative, **not an
automatic fallback** from managed backup/export errors. It requires separate
authorization for direct database access and the exact temporary single-IP
firewall mutation. The managed flow above never invokes it. Do not use this
path merely because a managed snapshot is older than requested.

### 1. Confirm source, private storage, and own Entra identity

Use an interactive **bash** shell, Node 22, Docker, and an already authorized
Azure CLI login. Disable command tracing; never paste tokens into commands or
prompts. The database administrator must already have approved **your own**
delegated Entra identity for database backup; do not borrow the app's managed
identity or grant yourself access. No user password is needed. A sign-in alone
does not grant database authorization.

These commands read target metadata from this branch, not from `.env` or
cached session notes. Compare them with the confirmed target before continuing.
The authoritative source schema is **`sunset`**, not `public`.

```bash
set -euo pipefail
set +x
umask 077
SUB=$(node -p "require('./azure.json').subscriptionId")
TENANT=$(node -p "require('./azure.json').tenantId")
RG=$(node -p "require('./azure.json').resourceGroup")
SERVER=$(node -p "require('./azure.json').postgresServer")
DB=$(node -p "require('./azure.json').postgresDatabase")
SCHEMA=$(node -p "require('./azure.json').postgresSchema")
test "$SCHEMA" = sunset
test "$(az account show --subscription "$SUB" --query tenantId -o tsv)" = "$TENANT"
HOST=$(az postgres flexible-server show --subscription "$SUB" -g "$RG" \
  -n "$SERVER" --query fullyQualifiedDomainName -o tsv)
printf 'Confirm source: subscription=%s server=%s host=%s database=%s schema=%s\n' \
  "$SUB" "$SERVER" "$HOST" "$DB" "$SCHEMA"
# Stop unless this is the explicitly authorized source.
read -r -p "Your approved Entra database login name: " PGUSER
read -r -p "Confirmed current public outbound IPv4 (one IP, not a CIDR): " CLIENT_IP
node -e 'if(require("node:net").isIP(process.argv[1])!==4 || process.argv[1]==="0.0.0.0") process.exit(1)' "$CLIENT_IP"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)-$$
PRIVATE="$HOME/.local/share/sunset-chess/backups/$STAMP-local-refresh"
mkdir -m 700 -p "$PRIVATE"
DUMPER="sunset-refresh-dump-$STAMP"
RULE="local-refresh-$STAMP"
```

Keep the directory private and outside every worktree, live storage, Docker
build context, and shared/synced folder. If Documents is synced, choose an
approved unsynced private directory instead. `*.dump`/`*.backup` are also ignored
by Git and Docker, but ignoring is not access control.

### 2. Temporary single-IP firewall, verified TLS, native PG16 dump

Keep the following in the same shell. The EXIT/INT/TERM trap removes the exact
temporary rule and helper on success **or failure**, and surfaces cleanup
failure. After a killed shell/host failure (which no trap can handle), explicitly
delete that exact rule before doing anything else; do not leave access open.
Never add `0.0.0.0`, a broad range, or modify existing application egress rules.
The operator needs separate, explicit firewall authorization; CI never has it.

```bash
cleanup_refresh() {
  result=$?
  trap - EXIT INT TERM
  unset TOKEN
  if ! az postgres flexible-server firewall-rule delete --subscription "$SUB" \
    -g "$RG" -n "$SERVER" --rule-name "$RULE" --yes --output none; then
    printf 'ERROR: remove temporary firewall rule %s manually now.\n' "$RULE" >&2
    result=1
  fi
  if ! docker rm --force "$DUMPER" >/dev/null; then
    printf 'ERROR: inspect and remove only helper %s.\n' "$DUMPER" >&2
    result=1
  fi
  exit "$result"
}
trap cleanup_refresh EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
az postgres flexible-server firewall-rule create --subscription "$SUB" \
  -g "$RG" -n "$SERVER" --rule-name "$RULE" \
  --start-ip-address "$CLIENT_IP" --end-ip-address "$CLIENT_IP" --output none

docker run --detach --name "$DUMPER" --cpus=1 --memory=512m \
  postgres:16 sleep infinity >/dev/null
docker inspect --format '{{.State.Running}}' "$DUMPER" | grep -qx true
# postgres:16 may lack roots. Supply trusted roots; never use sslmode=require,
# rejectUnauthorized=false, curl -k, or otherwise disable verification.
node --input-type=module -e \
  'import {rootCertificates} from "node:tls"; console.log(rootCertificates.join("\n"))' \
  > "$PRIVATE/roots.pem"
docker cp "$PRIVATE/roots.pem" "$DUMPER:/tmp/roots.pem"
TOKEN=$(az account get-access-token --subscription "$SUB" --resource-type oss-rdbms \
  --query accessToken --output tsv)
# Token goes through stdin, not docker -e PGPASSWORD=..., argv, logs, or a file.
printf '%s\n' "$TOKEN" | docker exec -i \
  -e PGHOST="$HOST" -e PGDATABASE="$DB" -e PGUSER="$PGUSER" \
  -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/tmp/roots.pem "$DUMPER" \
  sh -c 'IFS= read -r PGPASSWORD; export PGPASSWORD; exec pg_dump \
    --format=custom --schema=sunset --exclude-table-data=sunset.access_requests \
    --no-owner --no-acl --file=/tmp/sunset-cloud.dump'
unset TOKEN
docker cp "$DUMPER:/tmp/sunset-cloud.dump" "$PRIVATE/sunset-cloud.dump"
chmod 600 "$PRIVATE/sunset-cloud.dump"
shasum -a 256 "$PRIVATE/sunset-cloud.dump" > "$PRIVATE/SHA256SUMS"
printf 'sourceHost=%s\ndatabase=%s\nschema=%s\ncapturedUtc=%s\n' \
  "$HOST" "$DB" "$SCHEMA" "$STAMP" > "$PRIVATE/source.txt"
# End cloud access immediately, before local restore work.
exit
```

`pg_dump` obtains a transactionally consistent snapshot without changing source
rows. On failure retain no partial archive as a verified backup. No Documents
bind mount is used: macOS Docker may not support it here; `docker cp` works.
Record the private path, checksum, source identity, PG16 tool version, restore
results, and confirmed rule deletion in the handoff, never tokens or row contents.

### 3. Full isolated restore, verify, then opt in locally

Start a new shell with `set -euo pipefail; set +x; umask 077`. Set `PRIVATE` to
the exact retained directory above and choose a new unique `STAMP`; inspect
port 55433 availability first. Do not reuse the development stack's volume.
This intentionally creates new persistent local storage containing private
records; keep it private and retain it only as long as approved.

```bash
STAMP=$(date -u +%Y%m%dT%H%M%SZ)-$$
RESTORE="sunset-private-refresh-$STAMP"
VOLUME="$RESTORE-data"
(cd "$PRIVATE" && shasum -a 256 --check SHA256SUMS)
if docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  printf 'Refusing existing volume %s; select a new name.\n' "$VOLUME" >&2
  exit 1
fi
node -e 'console.log("POSTGRES_PASSWORD="+require("node:crypto").randomBytes(32).toString("hex"))' \
  > "$PRIVATE/local-postgres.env"
printf 'POSTGRES_USER=sunset_dev\nPOSTGRES_DB=sunset_refresh\n' \
  >> "$PRIVATE/local-postgres.env"
docker volume create "$VOLUME" >/dev/null
docker run --detach --name "$RESTORE" --cpus=1 --memory=1536m \
  --env-file "$PRIVATE/local-postgres.env" \
  --publish 127.0.0.1:55433:5432 \
  --mount "type=volume,source=$VOLUME,target=/var/lib/postgresql/data" \
  postgres:16 -c max_wal_size=256MB >/dev/null
for attempt in $(seq 1 30); do
  if docker exec "$RESTORE" pg_isready -U sunset_dev -d sunset_refresh; then break; fi
  sleep 2
done
docker exec "$RESTORE" pg_isready -U sunset_dev -d sunset_refresh
docker cp "$PRIVATE/sunset-cloud.dump" "$RESTORE:/tmp/sunset-cloud.dump"
docker exec "$RESTORE" pg_restore --username=sunset_dev --dbname=sunset_refresh \
  --exit-on-error --single-transaction --no-owner --no-acl /tmp/sunset-cloud.dump
docker exec -i "$RESTORE" psql -X -U sunset_dev -d sunset_refresh \
  -v ON_ERROR_STOP=1 > "$PRIVATE/restore-verification.txt" <<'SQL'
SET search_path = sunset;
SELECT version FROM postgres_migrations ORDER BY version;
SELECT format('SELECT %L AS table_name, count(*) FROM %I.%I;',
              tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname = 'sunset' ORDER BY tablename \gexec
SELECT conrelid::regclass AS table_name, conname, contype, convalidated
FROM pg_constraint WHERE connamespace = 'sunset'::regnamespace
ORDER BY 1, 2;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE connamespace = 'sunset'::regnamespace AND NOT convalidated) THEN
    RAISE EXCEPTION 'Unvalidated restored constraints';
  END IF;
END $$;
SQL
docker exec "$RESTORE" rm /tmp/sunset-cloud.dump
```

A full error-free restore validates archive integrity and rebuilds indexes and
constraints; table counts and constraint state are recorded privately. Inspect
the verification report (not child records), verify expected tables/migration
version and counts, and stop if anything is missing/unexpected. Do not call a
`pg_restore --list` alone an integrity check. Keep the native archive and report
outside the worktree. This new isolated restored database can become the private
local development/manual-testing database after verification; automated test fixtures remain
separate. If doing a separate disposable verification restore instead, stop and
remove only its uniquely named helper/storage afterward.

The direct dump explicitly excludes production `access_requests` data. Before
any manual config switch, run repository migrations only against the new local
clone, verify the authority table is empty, preserve/import only the old local
approved users/roles, and verify those approvals match exactly. Keep the old
local database and original private app config. This manual alternative does
not automate those approval/config-preservation steps; never grant local access
by importing production approvals or running companion role scripts.

Only after successful verification and target confirmation, update the private
local `.env`: `DATABASE_URL` points to `127.0.0.1:55433/sunset_refresh` with the
generated **local-only** password and **`PGSCHEMA=sunset`**. Leave
`TEST_DATABASE_URL` pointed at the separate synthetic/disposable DB. Never use
cloud Entra client secrets locally; keep the separate development audience and
approved delegated users. Run the server locally (not the default compose app,
whose internal `postgres` hostname points to a different database).

Do not run imports/migrations against the cloud. No source database modification,
automatic config switch, or overwrite is part of this procedure. The Commander
verifies only the selected local app after restart, without changing cloud
records or touching either legacy SQLite instance. Stop the new private helper
when not in use; remove its new volume/archive only after explicit retention
approval. Clean up roots/env scratch files when no longer needed, and confirm
the temporary Azure firewall rule is absent even if the operation failed.
