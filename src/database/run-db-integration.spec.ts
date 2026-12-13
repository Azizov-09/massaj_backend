import { assertP3bIntegrationDatabaseUrl } from './run-db-integration';

describe('Isolated PostgreSQL integration target guard', () => {
  const original = { port: process.env.MASSAJ_TEST_PG_PORT, url: process.env.TEST_DATABASE_URL };
  afterEach(() => {
    for (const [key, value] of Object.entries({ MASSAJ_TEST_PG_PORT: original.port, TEST_DATABASE_URL: original.url })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  it('accepts an explicitly confirmed separate local test instance', () => {
    const url = 'postgresql://p3b_tester:synthetic@127.0.0.1:55432/massaj_p3b_test';
    process.env.MASSAJ_TEST_PG_PORT = '55432';
    process.env.TEST_DATABASE_URL = url;
    expect(assertP3bIntegrationDatabaseUrl(url).port).toBe(55432);
  });
  it('rejects unconfirmed ports, remote hosts and different database identities', () => {
    delete process.env.MASSAJ_TEST_PG_PORT;
    delete process.env.TEST_DATABASE_URL;
    expect(() => assertP3bIntegrationDatabaseUrl('postgresql://p3b_tester:x@127.0.0.1:55432/massaj_p3b_test')).toThrow();
    for (const url of [
      'postgresql://p3b_tester:x@209.97.191.118:5432/massaj_p3b_test',
      'postgresql://postgres:x@127.0.0.1:5432/massaj_p3b_test',
      'postgresql://p3b_tester:x@127.0.0.1:5432/production',
    ]) expect(() => assertP3bIntegrationDatabaseUrl(url)).toThrow();
  });
});
