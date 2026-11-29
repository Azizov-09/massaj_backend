import configuration from './configuration';
import { environmentSchema } from './env.validation';

describe('Explicit API listen address', () => {
  const originalHost = process.env.HOST;
  afterEach(() => {
    if (originalHost === undefined) delete process.env.HOST;
    else process.env.HOST = originalHost;
  });

  it('preserves the existing default bind address', () => {
    delete process.env.HOST;
    expect(configuration().host).toBe('0.0.0.0');
  });

  it('supports loopback-only VPS smoke without changing port or HTTP routes', () => {
    process.env.HOST = '127.0.0.1';
    expect(configuration().host).toBe('127.0.0.1');
    const hostSchema = environmentSchema.extract('HOST');
    expect(hostSchema.validate('127.0.0.1').error).toBeUndefined();
    expect(hostSchema.validate('invalid-host').error).toBeDefined();
  });
});
