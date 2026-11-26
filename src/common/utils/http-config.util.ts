import { ForbiddenException } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

export function normalizeHttpOrigin(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '*') {
    throw new Error('Wildcard origin (*) is forbidden when CORS credentials are enabled');
  }
  const url = new URL(trimmed);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported frontend origin protocol: ${url.protocol}`);
  }
  return url.origin;
}

export function resolveTrustProxySetting(raw?: string | boolean | number): boolean | number {
  if (raw === undefined || raw === null || raw === '' || raw === false || raw === 0) {
    return false;
  }
  if (raw === true || raw === 'true') {
    return true;
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 5) {
      throw new Error(`Invalid TRUST_PROXY hop count: ${raw}`);
    }
    return raw === 0 ? false : raw;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  if (/^[1-5]$/.test(normalized)) {
    return Number(normalized);
  }
  throw new Error(`Invalid TRUST_PROXY setting: "${raw}". Use false, true, or 0..5`);
}

export function trustedFrontendOrigins(): string[] {
  const origins = new Set<string>();
  const addConfiguredOrigin = (value: string): void => {
    const origin = normalizeHttpOrigin(value);
    if (process.env.NODE_ENV === 'production' && !origin.startsWith('https://')) {
      throw new Error(`Production frontend origin must use HTTPS: ${origin}`);
    }
    origins.add(origin);
  };
  for (const value of (process.env.FRONTEND_ORIGINS ?? '').split(',')) {
    const origin = value.trim();
    if (origin) addConfiguredOrigin(origin);
  }
  if (process.env.FRONTEND_URL) addConfiguredOrigin(process.env.FRONTEND_URL);
  if (process.env.NODE_ENV !== 'production') {
    origins.add('http://localhost:5173');
    origins.add('http://localhost:3000');
  }
  return [...origins];
}

export function allowTrustedFrontendOrigin(
  origin: string | undefined,
  callback: (error: Error | null, allow?: boolean) => void,
): void {
  if (!origin) {
    callback(null, true);
    return;
  }
  let normalized: string;
  try {
    normalized = normalizeHttpOrigin(origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid request origin';
    callback(new ForbiddenException(message));
    return;
  }
  if (trustedFrontendOrigins().includes(normalized)) {
    callback(null, true);
    return;
  }
  callback(new ForbiddenException('Untrusted request origin'));
}

export function buildCorsOptions(): CorsOptions {
  return {
    origin: allowTrustedFrontendOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'Origin',
      'X-Request-Id',
      'Idempotency-Key',
    ],
    exposedHeaders: ['X-Request-Id'],
  };
}

export function buildApiHelmetMiddleware(): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: [`'none'`],
        scriptSrc: [`'none'`],
        styleSrc: [`'none'`],
        imgSrc: [`'none'`],
        connectSrc: [`'self'`],
        objectSrc: [`'none'`],
        baseUri: [`'none'`],
        formAction: [`'none'`],
        frameAncestors: [`'none'`],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
  });
}

export function buildSwaggerHelmetMiddleware(): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: [`'self'`],
        styleSrc: [`'self'`, `'unsafe-inline'`],
        imgSrc: [`'self'`, 'data:', 'validator.swagger.io'],
        scriptSrc: [`'self'`, `'unsafe-inline'`],
        objectSrc: [`'none'`],
        baseUri: [`'self'`],
        frameAncestors: [`'none'`],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
  });
}

export function durationToMilliseconds(value: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value.trim());
  if (!match) throw new Error(`Unsupported duration "${value}"; use s, m, h, or d`);
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return amount * multiplier;
}
