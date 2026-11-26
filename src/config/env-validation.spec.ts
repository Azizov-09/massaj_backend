import { environmentSchema } from './env.validation';

describe('Environment Schema Validation (AUD-14)', () => {
  const validDevBase = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/massaj',
    FRONTEND_URL: 'http://localhost:5173',
    JWT_ACCESS_SECRET: 'A9x!kL3mP8qR2vT6yZ0bN4cF7hJ1dW5s',
    JWT_REFRESH_SECRET: 'Z5w!nQ8pL2xV9cK4mB7jH1fD6tY3rG0a',
    JWT_ACCESS_EXPIRES_IN: '15m',
    JWT_REFRESH_EXPIRES_IN: '7d',
  };

  it('accepts omitted REDIS_URL and defaults TRUST_PROXY to false, SMS_ENABLED to false, REQUEST_BODY_LIMIT to 1mb', () => {
    const { error, value } = environmentSchema.validate(validDevBase, { abortEarly: false });
    expect(error).toBeUndefined();
    expect(value.REDIS_URL).toBeUndefined();
    expect(value.TRUST_PROXY).toBe('false');
    expect(value.SMS_ENABLED).toBe(false);
    expect(value.REQUEST_BODY_LIMIT).toBe('1mb');
    expect(value.DB_STATEMENT_TIMEOUT_MS).toBe(15000);
    expect(value.COOKIE_SAMESITE).toBe('lax');
  });

  it('validates COOKIE_SAMESITE options and forbids none unless COOKIE_SECURE=true', () => {
    expect(
      environmentSchema.validate({ ...validDevBase, COOKIE_SAMESITE: 'strict' }).value.COOKIE_SAMESITE,
    ).toBe('strict');
    expect(
      environmentSchema.validate({ ...validDevBase, COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'none' }).error,
    ).toBeDefined();
    expect(
      environmentSchema.validate({ ...validDevBase, COOKIE_SAMESITE: 'none' }).error,
    ).toBeDefined();
    expect(
      environmentSchema.validate({ ...validDevBase, COOKIE_SAMESITE: 'invalid' }).error,
    ).toBeDefined();

    const allowedNone = environmentSchema.validate({
      ...validDevBase,
      COOKIE_SECURE: 'true',
      COOKIE_SAMESITE: 'none',
    });
    expect(allowedNone.error).toBeUndefined();
    expect(allowedNone.value.COOKIE_SAMESITE).toBe('none');
  });

  it('rejects identical access/refresh secrets and low-entropy or placeholder secrets', () => {
    const sameRes = environmentSchema.validate({
      ...validDevBase,
      JWT_REFRESH_SECRET: validDevBase.JWT_ACCESS_SECRET,
    });
    expect(sameRes.error).toBeDefined();

    const lowEntropyRes = environmentSchema.validate({
      ...validDevBase,
      JWT_ACCESS_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(lowEntropyRes.error).toBeDefined();

    const placeholderRes = environmentSchema.validate({
      ...validDevBase,
      JWT_ACCESS_SECRET: 'changeme_please_replace_with_32_chars!',
    });
    expect(placeholderRes.error).toBeDefined();
  });

  it('enforces HTTPS FRONTEND_URL, COOKIE_SECURE=true, and SUPER_ADMIN bootstrap vars in production', () => {
    const missingProdReqs = environmentSchema.validate({
      ...validDevBase,
      NODE_ENV: 'production',
      FRONTEND_URL: 'http://crm.example.com',
      COOKIE_SECURE: 'false',
    });
    expect(missingProdReqs.error).toBeDefined();

    const validProd = environmentSchema.validate({
      ...validDevBase,
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://crm.example.com',
      COOKIE_SECURE: 'true',
      SUPER_ADMIN_PHONE: '+998901234567',
      SUPER_ADMIN_PASSWORD: 'StrongProdPassword!123',
      SUPER_ADMIN_FULL_NAME: 'Center Owner',
    });
    expect(validProd.error).toBeUndefined();
  });

  it('rejects unsupported TRUST_PROXY or invalid REQUEST_BODY_LIMIT values', () => {
    expect(
      environmentSchema.validate({ ...validDevBase, TRUST_PROXY: 'arbitrary-string' }).error,
    ).toBeDefined();
    expect(
      environmentSchema.validate({ ...validDevBase, REQUEST_BODY_LIMIT: '5gb' }).error,
    ).toBeDefined();
  });
});
