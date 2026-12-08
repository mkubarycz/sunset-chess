// @vitest-environment node
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testDatabase, testDatabaseConnectionString } from './testDatabase.js';

vi.mock('pg', async (importOriginal) => ({
  ...await importOriginal<typeof import('pg')>(),
  Pool: vi.fn(),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('disposable PostgreSQL URL guard', () => {
  it.each([
    'postgresql://test:synthetic@127.0.0.1:5432/test',
    'postgres://localhost/test',
    'postgresql://[::1]:5432/test',
  ])('preserves ordinary loopback URLs (%s) without opening a connection', (url) => {
    expect(testDatabaseConnectionString(url)).toBe(url);
    expect(Pool).not.toHaveBeenCalled();
  });

  it.each([
    'postgresql://127.0.0.1/test?host=remote.example',
    'postgresql://localhost/test?%68ost=remote.example',
    'postgresql://[::1]/test?hostaddr=192.0.2.1',
    'postgresql://localhost/test?sslmode=disable',
    'postgresql://remote.example/test',
    'https://127.0.0.1/test',
  ])('rejects unsafe URLs before constructing either pool (%s)', async (url) => {
    vi.stubEnv('TEST_DATABASE_URL', url);
    await expect(testDatabase()).rejects.toThrow(/TEST_DATABASE_URL/);
    expect(Pool).not.toHaveBeenCalled();
  });
});
