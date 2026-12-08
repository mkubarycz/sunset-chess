import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { openDatabase, quoteIdentifier, type Database } from '../server/database.js';
import { ChessRepository } from '../server/repository.js';

const tables = [
  'PlayerResource', 'ClubSessionResource', 'GameResource', 'RatingEventResource',
  'PairingCohortResource', 'CheckInResource',
] as const;
const columns: Record<typeof tables[number], readonly string[]> = {
  PlayerResource: ['id', 'name', 'rating', 'scanningIdentifier'],
  ClubSessionResource: ['id', 'type', 'name', 'createdAt', 'active', 'closedAt', 'pairingMode',
    'deletedAt', 'autoPairingsEnabled'],
  GameResource: ['id', 'tableNumber', 'createdAt', 'finishedAt', 'blackPlayerId', 'whitePlayerId',
    'result', 'cancelledAt', 'cancellationReason', 'eventId', 'startedAt', 'updatedAt'],
  RatingEventResource: ['id', 'playerId', 'gameId', 'previousRating', 'rating', 'delta',
    'recordedAt', 'reason', 'opponentId', 'result'],
  PairingCohortResource: ['eventId', 'playerId', 'cohort', 'snapshotRating'],
  CheckInResource: ['id', 'eventId', 'playerId', 'checkedInAt', 'gameId', 'placement', 'side', 'checkedOutAt'],
};
const optionalColumns = new Set(['updatedAt', 'autoPairingsEnabled']);
const manifestSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  integrity: z.literal('ok'),
  foreignKeyViolations: z.literal(0),
  tableCounts: z.record(z.string(), z.number().int().nonnegative()),
});
export interface ImportOptions {
  snapshot: string;
  manifest: string;
  expectedSha256: string;
  confirmEmptyDestination: boolean;
}

class ImportGuardError extends Error {}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function canonicalRows(rows: Array<Record<string, unknown>>): string {
  return JSON.stringify(rows.map((row) =>
    Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]]))));
}

// This function never calls application migrations on the source. It reads a
// standalone verified backup only, and returns counts rather than personal data.
export async function importSqliteBackup(db: Database, options: ImportOptions) {
  if (!options.confirmEmptyDestination) {
    throw new ImportGuardError('Explicit empty-destination confirmation is required.');
  }
  const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(options.manifest, 'utf8')));
  if (!parsed.success) throw new ImportGuardError('Backup manifest is invalid.');
  const manifest = parsed.data;
  if (!/^[a-f0-9]{64}$/.test(options.expectedSha256)
    || manifest.sha256 !== options.expectedSha256
    || hashFile(options.snapshot) !== manifest.sha256) {
    throw new ImportGuardError('Snapshot SHA-256 does not match the manifest and pinned hash.');
  }
  if (existsSync(`${options.snapshot}-wal`) || existsSync(`${options.snapshot}-journal`)) {
    throw new ImportGuardError('Import requires a standalone SQLite backup without a journal/WAL.');
  }
  const source = new DatabaseSync(options.snapshot, { readOnly: true });
  try {
    source.exec('PRAGMA query_only = ON; BEGIN;');
    const integrity = source.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new ImportGuardError('SQLite integrity check failed.');
    }
    if (source.prepare('PRAGMA foreign_key_check').all().length) {
      throw new ImportGuardError('SQLite foreign-key check failed.');
    }
    const tableNames = source.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map(({ name }) => name);
    if (JSON.stringify(tableNames) !== JSON.stringify([...tables, 'schema_migrations'].sort())) {
      throw new ImportGuardError('Snapshot contains an unsupported application table set.');
    }
    const data = tables.map((table) => {
      const sourceColumns = source.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
        .all().map(({ name }) => String(name));
      if (sourceColumns.some((column) => !columns[table].includes(column))
        || columns[table].some((column) => !optionalColumns.has(column) && !sourceColumns.includes(column))) {
        throw new ImportGuardError(`Unsupported snapshot columns in ${table}.`);
      }
      const order = table === 'PairingCohortResource' ? '"eventId", "playerId"' : 'id';
      const rows = source.prepare(`SELECT * FROM ${quoteIdentifier(table)} ORDER BY ${order}`).all();
      if (manifest.tableCounts[table] !== rows.length) {
        throw new ImportGuardError(`Manifest count mismatch for ${table}.`);
      }
      return { table, sourceColumns, rows, order };
    });
    const migrations = source.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all();
    if (manifest.tableCounts.schema_migrations !== migrations.length) {
      throw new ImportGuardError('Manifest migration count mismatch.');
    }
    if (hashFile(options.snapshot) !== manifest.sha256) {
      throw new ImportGuardError('Snapshot changed while being verified.');
    }
    return await db.transaction(async (tx) => {
      // Also excludes SQL writers not using the repository advisory lock.
      await tx.query(`LOCK TABLE ${[...tables, 'ongoing_game_seats', 'sqlite_imports']
        .map(quoteIdentifier).join(', ')} IN ACCESS EXCLUSIVE MODE`);
      for (const table of [...tables, 'ongoing_game_seats', 'sqlite_imports']) {
        const existing = await tx.query(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`);
        if (existing.rowCount) throw new ImportGuardError('Destination is not empty; import refused.');
      }
      const counts: Record<string, number> = {};
      for (const { table, sourceColumns, rows, order } of data) {
        const selection = sourceColumns.map(quoteIdentifier).join(', ');
        const insert = `INSERT INTO ${quoteIdentifier(table)} (${selection})
          VALUES (${sourceColumns.map((_, index) => `$${index + 1}`).join(', ')})`;
        for (const row of rows) {
          const values: SQLInputValue[] = sourceColumns.map((column) => row[column]);
          await tx.query(insert, values);
        }
        const imported = await tx.query(
          `SELECT ${selection} FROM ${quoteIdentifier(table)} ORDER BY ${order}`,
        );
        if (canonicalRows(imported.rows) !== canonicalRows(rows)) {
          throw new ImportGuardError(`Row equivalence check failed for ${table}.`);
        }
        counts[table] = rows.length;
      }
      await new ChessRepository(tx).assertRatingProjectionIntegrity();
      await tx.query('INSERT INTO sqlite_imports VALUES ($1, $2, $3::jsonb, $4::jsonb)', [
        manifest.sha256, new Date().toISOString(), JSON.stringify(migrations), JSON.stringify(counts),
      ]);
      for (const table of tables.filter((table) => table !== 'PlayerResource' && table !== 'PairingCohortResource')) {
        const maximum = await tx.query<{ next: number }>(
          `SELECT COALESCE(MAX(id), 0) + 1 AS next FROM ${quoteIdentifier(table)}`,
        );
        // Unlike setval(), ALTER ... RESTART rolls back with this transaction.
        await tx.query(`ALTER TABLE ${quoteIdentifier(table)} ALTER COLUMN id RESTART WITH ${maximum.rows[0].next}`);
      }
      return { sha256: manifest.sha256, integrity: 'ok', foreignKeyViolations: 0,
        equivalent: true, counts, sourceMigrationCount: migrations.length };
    });
  } finally {
    source.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const index = args.indexOf(flag);
    if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) {
      throw new ImportGuardError(`Required argument: ${flag}`);
    }
    return args[index + 1];
  };
  const options: ImportOptions = {
    snapshot: resolve(value('--snapshot')),
    manifest: resolve(value('--manifest')),
    expectedSha256: value('--sha256'),
    confirmEmptyDestination: args.includes('--confirm-empty-destination'),
  };
  if (!options.confirmEmptyDestination) throw new ImportGuardError('Explicit empty-destination confirmation is required.');
  const db = await openDatabase();
  try {
    console.log(JSON.stringify(await importSqliteBackup(db, options), null, 2));
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    // pg error details can contain personal field values. Never print them.
    console.error(error instanceof ImportGuardError ? error.message
      : 'Import failed. No application rows were committed; check configuration and source compatibility.');
    process.exitCode = 1;
  });
}
