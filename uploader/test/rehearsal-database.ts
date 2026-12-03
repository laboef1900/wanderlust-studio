/** The fixture pools and scrubbed child processes must connect using the URL alone. */
export function rehearsalDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.TEST_DATABASE_URL) {
    if (env.REHEARSAL_WRITER !== undefined) throw new Error('Explicit REHEARSAL_WRITER requires a disposable TEST_DATABASE_URL');
    return undefined;
  }
  // pg consults PG* defaults for fields not set by the URL, including SSL and
  // session options. Never copy the invoking shell's database environment to a child.
  if (Object.keys(env).some((name) => name.startsWith('PG'))) {
    throw new Error('Unset PG* environment variables before the restore rehearsal; use only TEST_DATABASE_URL');
  }
  const url = URL.parse(env.TEST_DATABASE_URL);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password
      || !url.hostname || !url.port || url.pathname.length <= 1 || url.search || url.hash) {
    throw new Error('TEST_DATABASE_URL must specify a PostgreSQL user, password, host, port and database with no query or fragment');
  }
  return url.href;
}
