import {
  allowTrustedFrontendOrigin,
  buildApiHelmetMiddleware,
  buildCorsOptions,
  buildSwaggerHelmetMiddleware,
  normalizeHttpOrigin,
  resolveTrustProxySetting,
  trustedFrontendOrigins,
} from './http-config.util';
import { redactSensitiveText } from './redaction.util';

describe('HTTP origin configuration', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalFrontendUrl = process.env.FRONTEND_URL;
  const originalFrontendOrigins = process.env.FRONTEND_ORIGINS;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
    if (originalFrontendOrigins === undefined) delete process.env.FRONTEND_ORIGINS;
    else process.env.FRONTEND_ORIGINS = originalFrontendOrigins;
  });

  it('normalizes configured URLs to browser Origin format', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://crm.example.com/app/';
    process.env.FRONTEND_ORIGINS = 'https://admin.example.com/, https://crm.example.com';

    expect(trustedFrontendOrigins()).toEqual([
      'https://admin.example.com',
      'https://crm.example.com',
    ]);
    expect(normalizeHttpOrigin('http://localhost:5173/')).toBe('http://localhost:5173');
  });

  it('forbids wildcard (*) origins when CORS credentials are enabled', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://crm.example.com';
    process.env.FRONTEND_ORIGINS = '*';

    expect(() => normalizeHttpOrigin('*')).toThrow('Wildcard origin (*) is forbidden');
    expect(() => trustedFrontendOrigins()).toThrow('Wildcard origin (*) is forbidden');
    expect(buildCorsOptions().credentials).toBe(true);
  });

  it('validates TRUST_PROXY settings safely with false default', () => {
    expect(resolveTrustProxySetting(undefined)).toBe(false);
    expect(resolveTrustProxySetting('false')).toBe(false);
    expect(resolveTrustProxySetting('0')).toBe(false);
    expect(resolveTrustProxySetting('1')).toBe(1);
    expect(resolveTrustProxySetting('true')).toBe(true);
    expect(() => resolveTrustProxySetting('loopback')).toThrow('Invalid TRUST_PROXY setting');
    expect(() => resolveTrustProxySetting(10)).toThrow('Invalid TRUST_PROXY hop count');
  });

  it('configures strict API CSP without unsafe-inline/unsafe-eval and scopes Swagger CSP without unsafe-eval', () => {
    const captureCsp = (mw: ReturnType<typeof buildApiHelmetMiddleware>): string => {
      let cspHeader = '';
      const req: any = { method: 'GET', url: '/test', headers: {} };
      const res: any = {
        setHeader: (name: string, value: string) => {
          if (name.toLowerCase() === 'content-security-policy') {
            cspHeader = String(value);
          }
        },
        removeHeader: jest.fn(),
        getHeader: jest.fn(),
      };
      mw(req, res, () => undefined);
      return cspHeader;
    };

    const apiCsp = captureCsp(buildApiHelmetMiddleware());
    const swaggerCsp = captureCsp(buildSwaggerHelmetMiddleware());

    expect(apiCsp).toContain("default-src 'none'");
    expect(apiCsp).toContain("script-src 'none'");
    expect(apiCsp).not.toContain('unsafe-inline');
    expect(apiCsp).not.toContain('unsafe-eval');

    expect(swaggerCsp).toContain("script-src 'self' 'unsafe-inline'");
    expect(swaggerCsp).not.toContain('unsafe-eval');
  });

  it('redacts connection credentials, bearer tokens, cookies, and API keys from logs/errors', () => {
    const raw =
      'Error connecting postgresql://p3b_tester:SuperSecret@127.0.0.1:5432/massaj?sslmode=disable Bearer eyJhbGciOiJIUzI1NiJ9.abc.def refresh_token=tok123 "password":"MyPassword!"';
    const clean = redactSensitiveText(raw);

    expect(clean).not.toContain('SuperSecret');
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).not.toContain('tok123');
    expect(clean).not.toContain('MyPassword!');
    expect(clean).toContain('postgresql://[REDACTED]@127.0.0.1:5432/massaj?sslmode=disable');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(clean).toContain('refresh_token=[REDACTED]');
    expect(clean).toContain('"password":"[REDACTED]"');
  });

  it('allows a configured realtime origin and rejects an untrusted origin', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://crm.example.com/';
    delete process.env.FRONTEND_ORIGINS;
    const allow = jest.fn();
    const reject = jest.fn();

    allowTrustedFrontendOrigin('https://crm.example.com', allow);
    allowTrustedFrontendOrigin('https://attacker.example', reject);

    expect(allow).toHaveBeenCalledWith(null, true);
    expect(reject).toHaveBeenCalledWith(expect.any(Error));
  });

  it('rejects an insecure configured production origin', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://crm.example.com';
    process.env.FRONTEND_ORIGINS = 'http://admin.example.com';

    expect(() => trustedFrontendOrigins()).toThrow('must use HTTPS');
  });
});
