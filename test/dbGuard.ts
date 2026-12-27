import pg from 'pg';

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Refuses to let destructive test setup (`DROP SCHEMA ... CASCADE`) run anywhere except a local
 * database whose name marks it as a test database. The target is resolved by `pg` itself, so
 * overrides such as `?host=` are checked too. Errors never include the URL or its credentials.
 */
export function assertDisposableTestDatabase(connectionString: string | undefined): void {
  let host: string;
  let database: string;
  try {
    if (!connectionString) throw new Error('empty');
    const target = new pg.Client({ connectionString }); // resolves settings; does not connect
    host = target.host.toLowerCase();
    database = target.database ?? '';
  } catch {
    throw new Error('Refusing destructive test setup: TEST_DATABASE_URL is missing or invalid.');
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error('Refusing destructive test setup: TEST_DATABASE_URL is not on localhost.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(database)) {
    throw new Error('Refusing destructive test setup: the database name must be marked as a test database, e.g. "fareeq_test".');
  }
}
