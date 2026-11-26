import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Response } from 'express';
import { DomainErrorCode } from '../errors/domain-codes';
import { RequestWithId, resolveOrCreateRequestId } from '../middleware/request-id.middleware';
import { redactSensitiveText } from '../utils/redaction.util';

const STATUS_DEFAULT_CODE: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: DomainErrorCode.VALIDATION_ERROR,
  [HttpStatus.UNAUTHORIZED]: DomainErrorCode.UNAUTHORIZED,
  [HttpStatus.FORBIDDEN]: DomainErrorCode.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: DomainErrorCode.NOT_FOUND,
  [HttpStatus.CONFLICT]: DomainErrorCode.CONFLICT,
  [HttpStatus.GONE]: DomainErrorCode.GONE,
  [HttpStatus.SERVICE_UNAVAILABLE]: DomainErrorCode.SERVICE_UNAVAILABLE,
};

const STATUS_DEFAULT_MESSAGE: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: "So'rov ma'lumotlari noto'g'ri",
  [HttpStatus.UNAUTHORIZED]: 'Tizimga kirish talab qilinadi',
  [HttpStatus.FORBIDDEN]: "Ushbu amal uchun ruxsat yo'q",
  [HttpStatus.NOT_FOUND]: "So'ralgan ma'lumot topilmadi",
  [HttpStatus.CONFLICT]: "Amalni bajarishda ziddiyat yuz berdi",
  [HttpStatus.GONE]: "Ushbu yo'l bekor qilingan",
  [HttpStatus.SERVICE_UNAVAILABLE]: "Xizmat vaqtincha band, qayta urinib ko'ring",
};

function defaultCodeForStatus(status: number): string {
  return (
    STATUS_DEFAULT_CODE[status] ??
    (status >= 500 ? DomainErrorCode.INTERNAL_ERROR : DomainErrorCode.BAD_REQUEST)
  );
}

function defaultUzbekMessageForStatus(status: number): string {
  return STATUS_DEFAULT_MESSAGE[status] ?? 'Ichki server xatoligi yuz berdi';
}

function extractExpressHttpError(exception: unknown): { status: number; type?: string } | null {
  if (!exception || typeof exception !== 'object') return null;
  const obj = exception as { status?: unknown; statusCode?: unknown; type?: unknown };
  const rawStatus = typeof obj.status === 'number' ? obj.status : obj.statusCode;
  if (typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 500) {
    return {
      status: rawStatus,
      type: typeof obj.type === 'string' ? obj.type : undefined,
    };
  }
  return null;
}

function isPgCheckOrConstraintError(exception: unknown): boolean {
  if (!exception || typeof exception !== 'object') return false;
  const code = (exception as { code?: unknown }).code;
  return (
    code === '23514' ||
    code === '23505' ||
    code === '23503' ||
    code === '40001' ||
    code === '40P01'
  );
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<RequestWithId>();
    const requestId = resolveOrCreateRequestId(request);
    response.setHeader('X-Request-Id', requestId);

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const rawResponse = exception.getResponse();
      const obj =
        typeof rawResponse === 'object' && rawResponse !== null
          ? (rawResponse as Record<string, unknown>)
          : null;

      const code =
        obj && typeof obj.code === 'string' ? obj.code : defaultCodeForStatus(status);
      const rawMessage =
        obj && obj.message !== undefined
          ? obj.message
          : typeof rawResponse === 'string'
            ? rawResponse
            : defaultUzbekMessageForStatus(status);

      const message = Array.isArray(rawMessage)
        ? "Kiritilgan ma'lumotlar noto'g'ri"
        : rawMessage;

      const safeBody: Record<string, unknown> = {
        statusCode: status,
        code,
        message,
        ...(Array.isArray(rawMessage) ? { details: rawMessage } : {}),
        timestamp: new Date().toISOString(),
        path: request.url,
        requestId,
      };
      if (obj && typeof obj.field === 'string') {
        safeBody.field = obj.field;
      }
      if (status >= 500) {
        this.logger.error(
          `[${requestId}] ${request.method} ${request.url} - ${redactSensitiveText(exception.message)}`,
          exception.stack ? redactSensitiveText(exception.stack) : undefined,
        );
      }
      response.status(status).json(safeBody);
      return;
    }

    // Never expose Prisma/PostgreSQL SQL, constraint names, or stack traces to clients
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = DomainErrorCode.INTERNAL_ERROR;
    let message = defaultUzbekMessageForStatus(HttpStatus.INTERNAL_SERVER_ERROR);

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        code = DomainErrorCode.CONFLICT;
        message = 'Takroriy yoki bir-biriga zid yozuv allaqachon mavjud';
      } else if (exception.code === 'P2003') {
        status = HttpStatus.BAD_REQUEST;
        code = DomainErrorCode.DATABASE_CONSTRAINT_CONFLICT;
        message = "Bog'liq ma'lumot topilmadi yoki cheklov buzildi";
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        code = DomainErrorCode.NOT_FOUND;
        message = "So'ralgan yozuv topilmadi";
      } else if (exception.code === 'P2034') {
        status = HttpStatus.CONFLICT;
        code = DomainErrorCode.CONFLICT;
        message = "Parallel o'zgartirish tufayli amal rad etildi. Qayta urinib ko'ring";
      } else {
        status = HttpStatus.BAD_REQUEST;
        code = DomainErrorCode.DATABASE_CONSTRAINT_CONFLICT;
        message = "Ma'lumotlar bazasi cheklovi bajarilmadi";
      }
    } else if (exception instanceof Prisma.PrismaClientValidationError) {
      status = HttpStatus.BAD_REQUEST;
      code = DomainErrorCode.VALIDATION_ERROR;
      message = "So'rov ma'lumotlari formati noto'g'ri";
    } else if (isPgCheckOrConstraintError(exception)) {
      status = HttpStatus.CONFLICT;
      code = DomainErrorCode.DATABASE_CONSTRAINT_CONFLICT;
      message = "Ma'lumotlar yaxlitligi cheklovi buzildi";
    } else {
      const expressErr = extractExpressHttpError(exception);
      if (expressErr?.status === HttpStatus.PAYLOAD_TOO_LARGE || expressErr?.type === 'entity.too.large') {
        status = HttpStatus.PAYLOAD_TOO_LARGE;
        code = DomainErrorCode.BAD_REQUEST;
        message = "So'rov hajmi belgilangan chegaradan katta";
      } else if (expressErr?.status === HttpStatus.BAD_REQUEST && expressErr.type === 'entity.parse.failed') {
        status = HttpStatus.BAD_REQUEST;
        code = DomainErrorCode.VALIDATION_ERROR;
        message = "JSON so'rov tanasi noto'g'ri formatda";
      }
    }

    this.logger.error(
      `[${requestId}] ${request.method} ${request.url} - ${redactSensitiveText(
        exception instanceof Error ? exception.message : 'Unknown error',
      )}`,
      exception instanceof Error && exception.stack ? redactSensitiveText(exception.stack) : undefined,
    );

    response.status(status).json({
      statusCode: status,
      code,
      message,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId,
    });
  }
}
