import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach } from 'vitest';
import { openDatabase, quoteIdentifier, type Database, type DatabaseConfig } from './database.js';

const fixtures: Array<{ db: Database; config: DatabaseConfig }> = [];

// No application/cloud URL fallback: tests require an explicitly selected,
// loopback disposable PostgreSQL server and create only uniquely named schemas.
export function testDatabaseConnectionString(connectionString: string | undefined): string {
  if (!connectionString) throw new Error('Tests require an explicit TEST_DATABASE_URL.');
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must point to a loopback disposable PostgreSQL server.');
  }
  if (url.search) throw new Error('TEST_DATABASE_URL must not contain query parameters or endpoint overrides.');
  return connectionString;
}

export async function testDatabase() {
  const connectionString = testDatabaseConnectionString(process.env.TEST_DATABASE_URL);
  const schema = `sunset_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString, max: 1 });
  try {
    await admin.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
  } finally {
    await admin.end();
  }
  const config: DatabaseConfig = { connectionString, schema, max: 3 };
  const db = await openDatabase(config);
  fixtures.push({ db, config });
  return { db, path: config };
}

afterEach(async () => {
  for (const { db, config } of fixtures.splice(0)) {
    await db.close();
    const admin = new Pool({ connectionString: config.connectionString, max: 1 });
    try {
      await admin.query(`DROP SCHEMA ${quoteIdentifier(config.schema!)} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
