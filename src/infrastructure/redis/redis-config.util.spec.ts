import { assertIsolatedBullMqRedisDb, parseRedisConnectionOptions } from './redis-config.util';

describe('parseRedisConnectionOptions & isolated E2E guard (AUD-11)', () => {
  it('parses standard redis URL and defaults db to 0 and port to 6379', () => {
    expect(parseRedisConnectionOptions('redis://localhost')).toEqual({
      host: 'localhost',
      port: 6379,
      username: undefined,
      password: undefined,
      db: 0,
      tls: undefined,
    });
  });

  it('extracts /15 db index, port, username, password, and rediss TLS options', () => {
    expect(
      parseRedisConnectionOptions('rediss://worker%40crm:s3cr%23t@127.0.0.1:6380/15'),
    ).toEqual({
      host: '127.0.0.1',
      port: 6380,
      username: 'worker@crm',
      password: 's3cr#t',
      db: 15,
      tls: {},
    });
  });

  it('preserves /15 db index for plain redis URL used by isolated E2E BullMQ', () => {
    const parsed = parseRedisConnectionOptions('redis://127.0.0.1:6379/15');
    expect(parsed.db).toBe(15);
    expect(parsed.tls).toBeUndefined();
  });

  it('throws on invalid URL, protocol, port, or non-numeric Redis db pathname', () => {
    expect(() => parseRedisConnectionOptions('not-a-url')).toThrow('Invalid REDIS_URL');
    expect(() => parseRedisConnectionOptions('redis://localhost:99999/0')).toThrow(
      'Invalid REDIS_URL',
    );
    expect(() => parseRedisConnectionOptions('http://localhost:6379/0')).toThrow(
      'Unsupported Redis URL protocol',
    );
    expect(() => parseRedisConnectionOptions('redis://localhost:0/0')).toThrow(
      'Invalid Redis port',
    );
    expect(() => parseRedisConnectionOptions('redis://localhost:6379/abc')).toThrow(
      'Invalid Redis DB index',
    );
  });

  it('assertIsolatedBullMqRedisDb passes when BullMQ connection db matches isolated test db 15', () => {
    const options = assertIsolatedBullMqRedisDb('redis://localhost:6379/15', 15);
    expect(options.db).toBe(15);
  });

  it('assertIsolatedBullMqRedisDb fails closed when BullMQ connection db mismatches test db 15', () => {
    expect(() => assertIsolatedBullMqRedisDb('redis://localhost:6379/0', 15)).toThrow(
      'Isolated E2E guard failed: BullMQ connection db (0) does not match expected test Redis db (15)',
    );
    expect(() => assertIsolatedBullMqRedisDb('redis://localhost:6379', 15)).toThrow(
      'does not match expected test Redis db (15)',
    );
  });
});
