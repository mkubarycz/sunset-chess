// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { importSqliteBackup } from '../scripts/import-sqlite.js';
import { quoteIdentifier } from './database.js';
import { ChessRepository } from './repository.js';
import { testDatabase } from './testDatabase.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

async function snapshot() {
  const { db } = await testDatabase();
  const repository = new ChessRepository(db);
  await repository.upsertPlayer(1000, 'Synthetic First');
  await repository.upsertPlayer(1001, 'Synthetic Second');
  const session = await repository.createClubSession('Import fixture');
  const game = await repository.createGame(1000, 1001, session.id);
  await repository.finalizeGame(game.id, '1/2-1/2');
  await repository.createEmptyGame();
  await repository.closeClubSession(session.id, 'cancel');
  const directory = mkdtempSync(join(tmpdir(), 'sunset-postgres-import-'));
  directories.push(directory);
  const path = join(directory, 'snapshot.sqlite');
  const source = new DatabaseSync(path);
  const counts: Record<string, number> = {};
  const tables = ['PlayerResource', 'ClubSessionResource', 'GameResource',
    'RatingEventResource', 'PairingCohortResource', 'CheckInResource'];
  try {
    for (const table of tables) {
      const { rows } = await db.query(`SELECT * FROM ${quoteIdentifier(table)}`);
      expect(rows.length).toBeGreaterThan(0);
      const columns = Object.keys(rows[0]);
      source.exec(`CREATE TABLE ${quoteIdentifier(table)} (${columns.map((column) =>
        `${quoteIdentifier(column)} ${rows.some((row) => typeof row[column] === 'number') ? 'INTEGER' : 'TEXT'}`
      ).join(', ')})`);
      const insert = source.prepare(`INSERT INTO ${quoteIdentifier(table)}
        VALUES (${columns.map(() => '?').join(', ')})`);
      for (const row of rows) {
        insert.run(...columns.map((column) => {
          const value: unknown = row[column];
          if (value === null || typeof value === 'string' || typeof value === 'number') return value;
          throw new Error('Unsupported fixture field type.');
        }));
      }
      counts[table] = rows.length;
    }
    source.exec(`CREATE TABLE schema_migrations(version INTEGER, applied_at TEXT);
      INSERT INTO schema_migrations VALUES(17, '2026-01-01T00:00:00.000Z')`);
    counts.schema_migrations = 1;
  } finally {
    source.close();
  }
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  const manifest = join(directory, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({
    sha256, integrity: 'ok', foreignKeyViolations: 0, tableCounts: counts,
  }));
  return { options: { snapshot: path, manifest, expectedSha256: sha256,
    confirmEmptyDestination: true }, repository, counts };
}

it('imports equivalent records and history, preserves the snapshot, and advances identities', async () => {
  const source = await snapshot();
  const { db } = await testDatabase();
  const result = await importSqliteBackup(db, source.options);
  const repository = new ChessRepository(db);
  expect(result.equivalent).toBe(true);
  expect(await repository.listPlayers()).toEqual(await source.repository.listPlayers());
  expect(await repository.listGames()).toEqual(await source.repository.listGames());
  expect(await repository.listRatingEvents()).toEqual(await source.repository.listRatingEvents());
  expect(await repository.listCheckIns()).toEqual(await source.repository.listCheckIns());
  const maximum = Math.max(...(await repository.listGames()).map(({ id }) => id));
  expect((await repository.createEmptyGame()).id).toBeGreaterThan(maximum);
  expect(createHash('sha256').update(readFileSync(source.options.snapshot)).digest('hex'))
    .toBe(source.options.expectedSha256);
  await expect(importSqliteBackup(db, source.options)).rejects.toThrow('Destination is not empty');
});

it('refuses a mismatched pinned backup hash without inserting application records', async () => {
  const source = await snapshot();
  const { db } = await testDatabase();
  await expect(importSqliteBackup(db, { ...source.options, expectedSha256: '0'.repeat(64) }))
    .rejects.toThrow('SHA-256');
  expect(await new ChessRepository(db).listPlayers()).toEqual([]);
});
