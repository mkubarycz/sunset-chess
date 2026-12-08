import { openDatabase } from '../server/database.js';

const db = await openDatabase();
try {
  const { rows } = await db.query('SELECT version, applied_at FROM postgres_migrations ORDER BY version');
  console.log(JSON.stringify({ engine: 'postgresql', migrations: rows }));
} finally {
  await db.close();
}
