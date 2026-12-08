# Explicitly requested private local Azure database refresh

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

## 1. Confirm source, private storage, and own Entra identity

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
PRIVATE="$HOME/Documents/SunsetChess-backups/$STAMP-local-refresh"
mkdir -m 700 -p "$PRIVATE"
DUMPER="sunset-refresh-dump-$STAMP"
RULE="local-refresh-$STAMP"
```

Keep the directory private and outside every worktree, live storage, Docker
build context, and shared/synced folder. If Documents is synced, choose an
approved unsynced private directory instead. `*.dump`/`*.backup` are also ignored
by Git and Docker, but ignoring is not access control.

## 2. Temporary single-IP firewall, verified TLS, native PG16 dump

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
    --format=custom --schema=sunset --no-owner --no-acl --file=/tmp/sunset-cloud.dump'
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

## 3. Full isolated restore, verify, then opt in locally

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
