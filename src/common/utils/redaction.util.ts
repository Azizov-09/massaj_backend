const CONNECTION_URI_RE = /\b(postgres(?:ql)?|redis(?:s)?):\/\/([^\s:@/]+:[^\s@/]*@)?([^\s"']+)/gi;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi;
const COOKIE_TOKEN_RE = /\b(refresh_token|access_token)=([^\s;,"']+)/gi;
const SENSITIVE_KV_RE =
  /("(?:password|currentPassword|newPassword|passwordHash|refreshToken|refreshTokenHash|accessToken|apiKey|authorization|cookie|secret|jwtAccessSecret|jwtRefreshSecret|smsApiKey)"\s*:\s*")([^"]*)(")/gi;
const EQUALS_SECRET_RE =
  /\b(password|currentPassword|newPassword|passwordHash|refreshToken|refreshTokenHash|accessToken|apiKey|SMS_API_KEY|JWT_ACCESS_SECRET|JWT_REFRESH_SECRET|DATABASE_URL|REDIS_URL)=([^\s,;]+)/gi;

export function redactSensitiveText(raw: string): string {
  return raw
    .replace(CONNECTION_URI_RE, (_m, scheme: string, _creds: string, rest: string) => {
      const safeRest = rest.split('@').pop() ?? rest;
      return `${scheme}://[REDACTED]@${safeRest}`;
    })
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(COOKIE_TOKEN_RE, '$1=[REDACTED]')
    .replace(SENSITIVE_KV_RE, '$1[REDACTED]$3')
    .replace(EQUALS_SECRET_RE, '$1=[REDACTED]');
}

export function redactErrorMessage(error: unknown, fallback = 'Unexpected error'): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
  return redactSensitiveText(message);
}
