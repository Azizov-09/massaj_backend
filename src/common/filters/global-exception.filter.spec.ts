import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalExceptionFilter } from './global-exception.filter';

describe('GlobalExceptionFilter', () => {
  function makeHost(requestId?: string) {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const setHeader = jest.fn();
    const request = {
      method: 'POST',
      url: '/api/v1/service-assignments',
      headers: {},
      requestId,
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => ({ status, setHeader }),
      }),
    } as unknown as ArgumentsHost;
    return { host, status, json, setHeader };
  }

  it('preserves domain code, Uzbek message, and requestId on HttpException', () => {
    const filter = new GlobalExceptionFilter();
    const { host, status, json, setHeader } = makeHost('req-12345678');

    filter.catch(
      new ConflictException({
        code: 'BILLING_PARENT_AMBIGUOUS',
        message: "Bola uchun asosiy vasiy aniq emas",
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(setHeader).toHaveBeenCalledWith('X-Request-Id', 'req-12345678');
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        code: 'BILLING_PARENT_AMBIGUOUS',
        message: "Bola uchun asosiy vasiy aniq emas",
        requestId: 'req-12345678',
      }),
    );
  });

  it('sanitizes uncaught Prisma / SQL errors without leaking SQL or stack traces', () => {
    const filter = new GlobalExceptionFilter();
    const { host, status, json } = makeHost('req-87654321');
    const rawSqlErr = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the constraint: `Appointment_specialistId_startAt_active_key` SELECT * FROM "Appointment"',
      { code: 'P2002', clientVersion: '6.16.2', meta: { target: ['specialistId', 'startAt'] } },
    );

    filter.catch(rawSqlErr, host);

    expect(status).toHaveBeenCalledWith(409);
    const body = json.mock.calls[0][0] as Record<string, unknown>;
    expect(body.requestId).toBe('req-87654321');
    expect(body.code).toBe('CONFLICT');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('SELECT *');
    expect(serialized).not.toContain('Appointment_specialistId_startAt_active_key');
    expect(serialized).not.toContain('stack');
  });

  it('normalizes ValidationPipe message arrays to Uzbek message + details + VALIDATION_ERROR code', () => {
    const filter = new GlobalExceptionFilter();
    const { host, status, json } = makeHost('req-val-1234');

    filter.catch(
      new BadRequestException({
        statusCode: 400,
        message: ['property price should not exist'],
        error: 'Bad Request',
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: "Kiritilgan ma'lumotlar noto'g'ri",
        details: ['property price should not exist'],
        requestId: 'req-val-1234',
      }),
    );
  });

  it('preserves 503 SERIALIZATION_RETRY_EXHAUSTED with requestId and maps raw 40P01 deadlocks safely', () => {
    const filter = new GlobalExceptionFilter();
    const first = makeHost('req-serial-503');
    filter.catch(
      new ServiceUnavailableException({
        code: 'SERIALIZATION_RETRY_EXHAUSTED',
        message: 'Retry later',
      }),
      first.host,
    );
    expect(first.status).toHaveBeenCalledWith(503);
    expect(first.setHeader).toHaveBeenCalledWith('X-Request-Id', 'req-serial-503');
    expect(first.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 503,
        code: 'SERIALIZATION_RETRY_EXHAUSTED',
        requestId: 'req-serial-503',
      }),
    );

    const second = makeHost('req-deadlock-40p01');
    filter.catch(Object.assign(new Error('deadlock detected on relation'), { code: '40P01' }), second.host);
    expect(second.status).toHaveBeenCalledWith(409);
    expect(second.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        code: 'DATABASE_CONSTRAINT_CONFLICT',
        requestId: 'req-deadlock-40p01',
      }),
    );
  });

  it('redacts connection strings, bearer tokens, and passwords in error logs and hides internals from 500 HTTP responses', () => {
    const loggerSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const filter = new GlobalExceptionFilter();
    const { host, status, json } = makeHost('req-leak-500');

    const leaky = new Error(
      'Failed postgresql://p3b_tester:SecretPass123@127.0.0.1:5432/massaj with Bearer jwt.abc.xyz',
    );
    filter.catch(leaky, host);

    expect(status).toHaveBeenCalledWith(500);
    const responseBody = JSON.stringify(json.mock.calls[0][0]);
    expect(responseBody).not.toContain('SecretPass123');
    expect(responseBody).not.toContain('jwt.abc.xyz');
    expect(responseBody).not.toContain('postgresql://');

    const logged = loggerSpy.mock.calls.map((c) => c.join(' ')).join(' ');
    expect(logged).not.toContain('SecretPass123');
    expect(logged).not.toContain('jwt.abc.xyz');
    expect(logged).toContain('postgresql://[REDACTED]@127.0.0.1:5432/massaj');
    expect(logged).toContain('Bearer [REDACTED]');

    loggerSpy.mockRestore();
  });

  it('maps Express PayloadTooLargeError (status 413) to HTTP 413 without converting to 500', () => {
    const filter = new GlobalExceptionFilter();
    const { host, status, json } = makeHost('req-413-limit');

    const payloadErr = Object.assign(new Error('request entity too large'), {
      status: 413,
      statusCode: 413,
      type: 'entity.too.large',
    });
    filter.catch(payloadErr, host);

    expect(status).toHaveBeenCalledWith(413);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 413,
        code: 'BAD_REQUEST',
        requestId: 'req-413-limit',
      }),
    );
  });
});
