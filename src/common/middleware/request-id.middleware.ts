import { Injectable, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export interface RequestWithId extends Request {
  requestId?: string;
}

export function resolveOrCreateRequestId(request: Pick<RequestWithId, 'headers' | 'requestId'>): string {
  if (request.requestId && SAFE_REQUEST_ID_RE.test(request.requestId)) {
    return request.requestId;
  }
  const incoming = request.headers?.['x-request-id'];
  const raw = Array.isArray(incoming) ? incoming[0] : incoming;
  if (typeof raw === 'string' && SAFE_REQUEST_ID_RE.test(raw.trim())) {
    return raw.trim();
  }
  return randomUUID();
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: RequestWithId, res: Response, next: NextFunction): void {
    const requestId = resolveOrCreateRequestId(req);
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  }
}
