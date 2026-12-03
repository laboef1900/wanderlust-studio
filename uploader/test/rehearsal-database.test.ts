import { describe, expect, it } from 'vitest';
import { rehearsalDatabaseUrl } from './rehearsal-database.js';

const complete = 'postgresql://fixture:private@localhost:5432/scratch';

describe('restore rehearsal database preflight', () => {
  it('rejects an ambient port before the parent could target a different database from the children', () => {
    expect(() => rehearsalDatabaseUrl({ TEST_DATABASE_URL: 'postgresql://fixture@localhost/scratch', PGPORT: '55432' }))
      .toThrow('Unset PG*');
  });
  it.each(['PGOPTIONS', 'PGSSLMODE', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE'])('rejects ambient %s even with a complete URL', (name) => {
    expect(() => rehearsalDatabaseUrl({ TEST_DATABASE_URL: complete, [name]: 'ambient' })).toThrow('Unset PG*');
  });
  it.each([
    'postgresql://localhost:5432/scratch', 'postgresql://fixture@localhost:5432/scratch',
    'postgresql://fixture:private@localhost/scratch', 'postgresql://fixture:private@localhost:5432/',
    `${complete}?host=elsewhere`, `${complete}#fragment`, 'not a connection URL',
  ])('refuses incomplete or overridden target %# without echoing credentials', (target) => {
    expect(() => rehearsalDatabaseUrl({ TEST_DATABASE_URL: target })).toThrow(
      /^TEST_DATABASE_URL must specify a PostgreSQL user, password, host, port and database with no query or fragment$/,
    );
  });
  it('uses the explicit disposable target, never DATABASE_URL', () => {
    expect(rehearsalDatabaseUrl({ TEST_DATABASE_URL: complete, DATABASE_URL: 'another database' })).toBe(complete);
    expect(rehearsalDatabaseUrl({ DATABASE_URL: complete })).toBeUndefined();
  });
});
