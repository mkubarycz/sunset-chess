// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { PostgresAccessRequestStore } from './accessRequests.js';
import { openDatabase } from './database.js';
import { testDatabase } from './testDatabase.js';

const requester = {
  tenantId: '11111111-2222-4333-8444-555555555555',
  userId: '22222222-2222-4333-8444-555555555555',
};
const owner = {
  tenantId: '33333333-2222-4333-8444-555555555555',
  userId: '44444444-2222-4333-8444-555555555555',
};

describe('persistent access requests', () => {
  it('deduplicates concurrent requests, retains decisions and separates tenant identities', async () => {
    const { db } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    await Promise.all([store.request(requester, 'Teacher'), store.request(requester, 'Teacher')]);
    expect(await store.list(0)).toHaveLength(1);
    const pending = await store.get(requester);
    await expect(store.review(requester, 'revoked', owner)).rejects.toThrow('Only approved');
    await store.review(requester, 'denied', owner);
    expect(await store.request(requester, 'New display label')).toMatchObject({
      status: 'denied', requestedAt: pending?.requestedAt,
      reviewerTenantId: owner.tenantId, reviewerUserId: owner.userId,
    });
    await store.request({ ...requester, tenantId: owner.tenantId }, 'Same label');
    expect(await store.list(0)).toHaveLength(2);
    await expect(store.review(owner, 'approved', owner)).rejects.toThrow('not found');
  });

  it('preserves approval across database connections and persists revocation', async () => {
    const { db, path } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    await store.request(requester, 'Teacher');
    await store.review(requester, 'approved', owner);
    const reopened = await openDatabase(path);
    try {
      const persisted = new PostgresAccessRequestStore(reopened);
      expect(await persisted.get(requester)).toMatchObject({ status: 'approved' });
      await persisted.review(requester, 'revoked', owner);
      expect(await store.request(requester, 'Teacher')).toMatchObject({ status: 'revoked' });
    } finally {
      await reopened.close();
    }
  });

  it('upgrades a version-1 schema without rewriting its club data and is idempotent', async () => {
    const { db, path } = await testDatabase();
    await db.query('INSERT INTO "PlayerResource" (id, name) VALUES (1000, $1)', ['Synthetic player']);
    await db.query('DROP TABLE access_requests');
    await db.query('DELETE FROM postgres_migrations WHERE version >= 2');
    const original = await db.query('SELECT applied_at FROM postgres_migrations WHERE version = 1');
    const upgraded = await openDatabase(path);
    try {
      expect((await upgraded.query('SELECT name FROM "PlayerResource"')).rows)
        .toEqual([{ name: 'Synthetic player' }]);
      expect((await upgraded.query('SELECT version FROM postgres_migrations ORDER BY version')).rows)
        .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
      expect((await upgraded.query('SELECT applied_at FROM postgres_migrations WHERE version = 1')).rows)
        .toEqual(original.rows);
      expect(await new PostgresAccessRequestStore(upgraded).list(0)).toEqual([]);
    } finally {
      await upgraded.close();
    }
  });

  it('defaults approvals to User, limits role edits to approved accounts and refreshes only display metadata', async () => {
    const { db } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    const pending = await store.request(requester, 'Teacher');
    expect(pending).toMatchObject({ role: 'user', username: null, email: null });
    await expect(store.setRole(requester, 'admin', owner)).rejects.toThrow('Only approved');
    await store.review(requester, 'approved', owner);
    expect(await store.get(requester)).toMatchObject({ status: 'approved', role: 'user' });
    await store.setRole(requester, 'admin', owner);
    const approved = await store.get(requester);
    await store.refreshProfile(requester, 'New name', { username: 'Teacher name', email: 'teacher@example.test' });
    expect(await store.get(requester)).toEqual({
      ...approved, displayName: 'New name', username: 'Teacher name', email: 'teacher@example.test',
    });
    await store.setRole(requester, 'user', owner);
    expect(await store.get(requester)).toMatchObject({ role: 'user' });
    await store.setRole(requester, 'admin', owner);
    await store.review(requester, 'revoked', owner);
    await expect(store.setRole(requester, 'admin', owner)).rejects.toThrow('Only approved');
    await store.review(requester, 'approved', owner);
    expect(await store.get(requester)).toMatchObject({ role: 'user' });
  });

  it('additively upgrades migration 2, retaining records and backfilling only existing approvals as Admin', async () => {
    const { db, path } = await testDatabase();
    const store = new PostgresAccessRequestStore(db);
    await store.request(requester, 'Existing admin');
    await store.review(requester, 'approved', owner);
    await store.request(owner, 'Existing pending');
    await db.query('INSERT INTO "PlayerResource" (id, name) VALUES (1000, $1)', ['Preserved player']);
    await db.query('ALTER TABLE access_requests DROP COLUMN role, DROP COLUMN username, DROP COLUMN email');
    await db.query('DELETE FROM postgres_migrations WHERE version = 3');
    const migrations = (await db.query('SELECT * FROM postgres_migrations ORDER BY version')).rows;
    const records = (await db.query('SELECT * FROM access_requests ORDER BY user_id')).rows;
    const upgraded = await openDatabase(path);
    try {
      expect((await upgraded.query('SELECT * FROM postgres_migrations WHERE version < 3 ORDER BY version')).rows)
        .toEqual(migrations);
      expect((await upgraded.query('SELECT * FROM access_requests ORDER BY user_id')).rows)
        .toEqual(records.map((record) => ({
          ...record, role: record.status === 'approved' ? 'admin' : 'user', username: null, email: null,
        })));
      expect((await upgraded.query('SELECT name FROM "PlayerResource"')).rows)
        .toEqual([{ name: 'Preserved player' }]);
      await store.request({ ...requester, userId: '66666666-2222-4333-8444-555555555555' }, 'New pending');
      const reopened = await openDatabase(path);
      try {
        expect((await new PostgresAccessRequestStore(reopened).get(requester))?.role).toBe('admin');
        expect((await reopened.query('SELECT version FROM postgres_migrations ORDER BY version')).rows)
          .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
      } finally {
        await reopened.close();
      }
    } finally {
      await upgraded.close();
    }
  });
});
