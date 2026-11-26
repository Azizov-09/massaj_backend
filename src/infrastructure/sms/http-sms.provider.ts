import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import { AppConfiguration } from '../../config/configuration';
import { redactErrorMessage, redactSensitiveText } from '../../common/utils/redaction.util';
import { SmsProvider, SmsSendRequest, SmsSendResult } from './sms.provider';

interface SmsProviderResponse {
  id?: string;
  messageId?: string;
}

export class SmsDeliveryError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly httpStatus?: number,
  ) {
    super(redactSensitiveText(message));
    this.name = 'SmsDeliveryError';
  }
}

export function classifySmsHttpStatus(status: number): { retryable: boolean } {
  if (status === 408 || status === 429 || status >= 500) {
    return { retryable: true };
  }
  return { retryable: false };
}

@Injectable()
export class HttpSmsProvider implements SmsProvider {
  private readonly logger = new Logger(HttpSmsProvider.name);

  constructor(private readonly config: ConfigService<AppConfiguration>) {}

  async send(request: SmsSendRequest): Promise<SmsSendResult> {
    const apiUrl = this.config.getOrThrow('sms.apiUrl', { infer: true });
    const apiKey = this.config.getOrThrow('sms.apiKey', { infer: true });
    const sender = this.config.getOrThrow('sms.sender', { infer: true });
    const timeoutMs = this.config.get('sms.timeoutMs', { infer: true }) ?? 5000;
    const maxRetries = this.config.get('sms.maxRetries', { infer: true }) ?? 2;

    let lastError: SmsDeliveryError | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ to: request.phone, from: sender, text: request.message }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
          const { retryable } = classifySmsHttpStatus(response.status);
          const error = new SmsDeliveryError(
            `SMS provider rejected request with HTTP ${response.status}`,
            retryable,
            response.status,
          );
          if (!retryable) {
            throw new UnrecoverableError(error.message);
          }
          lastError = error;
          if (attempt < maxRetries) {
            continue;
          }
          throw error;
        }

        const body: unknown = await response.json().catch(() => ({}));
        const data = typeof body === 'object' && body !== null ? (body as SmsProviderResponse) : {};
        return { providerMessageId: data.messageId ?? data.id };
      } catch (error) {
        if (error instanceof UnrecoverableError) {
          throw error;
        }
        const safeMsg = redactErrorMessage(error, 'SMS delivery error').split(apiKey).join('[REDACTED]');
        if (error instanceof SmsDeliveryError) {
          lastError = error;
          if (!error.retryable || attempt >= maxRetries) {
            throw error;
          }
          continue;
        }
        const retryableError = new SmsDeliveryError(`SMS transient transport error: ${safeMsg}`, true);
        lastError = retryableError;
        this.logger.warn(`SMS attempt ${attempt + 1}/${maxRetries + 1} failed: ${retryableError.message}`);
        if (attempt >= maxRetries) {
          throw retryableError;
        }
      }
    }

    throw lastError ?? new SmsDeliveryError('SMS delivery failed', false);
  }
}
