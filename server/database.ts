import { ManagedIdentityCredential } from '@azure/identity';
import { Pool, types, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';
import { accessRequestsSchema, accessRolesSchema, postgresSchema } from './postgresSchema.js';

// Counts, sums and row_number return int8 in PostgreSQL. Application IDs and counts
// are JavaScript numbers; refuse values that would silently lose precision.
types.setTypeParser(20, (value) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('Database integer exceeds the safe number range.');
  return parsed;
});

export type DatabaseConfig = PoolConfig & { schema?: string };

export function databaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const clientId = env.PG_MANAGED_IDENTITY_CLIENT_ID;
  if (clientId) {
    if (env.DATABASE_URL) throw new Error('Configure managed identity or DATABASE_URL, not both.');
    if (!env.PGHOST || !env.PGDATABASE || !env.PGUSER) {
      throw new Error('Managed identity requires PGHOST, PGDATABASE and PGUSER.');
    }
    const credential = new ManagedIdentityCredential({ clientId });
    return {
      host: env.PGHOST,
      port: Number(env.PGPORT ?? 5432),
      database: env.PGDATABASE,
      user: env.PGUSER,
      password: async () => {
        const token = await credential.getToken('https://ossrdbms-aad.database.windows.net/.default');
        return token.token;
      },
      ssl: { rejectUnauthorized: true },
      schema: env.PGSCHEMA,
      options: env.PGOPTIONS,
    };
  }
  if (!env.DATABASE_URL || !/^postgres(?:ql)?:\/\//.test(env.DATABASE_URL)) {
    throw new Error('Set an explicit PostgreSQL DATABASE_URL or PG_MANAGED_IDENTITY_CLIENT_ID.');
  }
  return { connectionString: env.DATABASE_URL, schema: env.PGSCHEMA, options: env.PGOPTIONS };
}

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export class Database {
  private closed = false;
  constructor(
    private readonly pool: Pool,
    private readonly client?: PoolClient,
  ) {}

  query<T extends QueryResultRow = QueryResultRow>(sql: string, values: unknown[] = []) {
    return (this.client ?? this.pool).query<T>(sql, values);
  }

  async transaction<T>(action: (db: Database) => Promise<T>): Promise<T> {
    if (this.client) return action(this);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // SQLite's BEGIN IMMEDIATE serialized domain mutations. Retain that
      // guarantee across processes/pool connections, scoped to this schema.
      // In particular, finalization and next-game pairing must be indivisible.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema(), 144319))");
      const result = await action(new Database(this.pool, client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.client) throw new Error('Only the database owner can close the pool.');
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}

export async function openDatabase(config: DatabaseConfig = databaseConfig()): Promise<Database> {
  const { schema = 'public', ...connection } = config;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Invalid PostgreSQL schema name.');
  const pool = new Pool({
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    ...connection,
    // Do not allow caller options to replace the explicitly selected schema.
    options: `${connection.options ?? ''} -c search_path=${schema}`,
  });
  pool.on('error', (error: Error) => {
    console.error('An idle PostgreSQL connection failed:', error.message);
  });
  const db = new Database(pool);
  try {
    await db.transaction(async (tx) => {
      const exists = await tx.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
      if (!exists.rowCount) throw new Error('The configured PostgreSQL schema does not exist.');
      await tx.query(`
        CREATE TABLE IF NOT EXISTS postgres_migrations (
          version integer PRIMARY KEY,
          applied_at text NOT NULL
        )
      `);
      const applied = await tx.query('SELECT version FROM postgres_migrations ORDER BY version');
      if (applied.rows.some(({ version }) => ![1, 2, 3].includes(version))
        || (applied.rowCount && applied.rows[0].version !== 1)) {
        throw new Error('Database contains an unsupported PostgreSQL migration version.');
      }
      if (!applied.rowCount) {
        await tx.query(postgresSchema);
        await tx.query('INSERT INTO postgres_migrations VALUES (1, $1)', [new Date().toISOString()]);
      }
      if (!applied.rows.some(({ version }) => version === 2)) {
        await tx.query(accessRequestsSchema);
        await tx.query('INSERT INTO postgres_migrations VALUES (2, $1)', [new Date().toISOString()]);
      }
      if (!applied.rows.some(({ version }) => version === 3)) {
        await tx.query(accessRolesSchema);
        await tx.query('INSERT INTO postgres_migrations VALUES (3, $1)', [new Date().toISOString()]);
      }
    });
    return db;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export async function checkDatabase(db: Database): Promise<void> {
  await db.query('SELECT 1');
}
