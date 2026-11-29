import * as Joi from 'joi';

const WEAK_SECRET_FRAGMENTS = ['changeme', 'password', '12345678', 'qwertyui', 'secret_secret', 'default_secret'];

function validateJwtSecretStrength(value: string, helpers: Joi.CustomHelpers): string | Joi.ErrorReport {
  const uniqueChars = new Set(value).size;
  if (uniqueChars < 8) {
    return helpers.error('any.invalid', { message: 'JWT secret entropy is too low (min 8 unique characters required)' });
  }
  const lower = value.toLowerCase();
  if (WEAK_SECRET_FRAGMENTS.some((frag) => lower.includes(frag))) {
    return helpers.error('any.invalid', { message: 'JWT secret contains predictable weak placeholder text' });
  }
  return value;
}

export const environmentSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().default(3000),
  HOST: Joi.string().ip().default('0.0.0.0'),
  DATABASE_URL: Joi.string().uri({ scheme: ['postgres', 'postgresql'] }).required(),
  DB_CONNECT_TIMEOUT_S: Joi.number().integer().min(1).max(60).default(10),
  DB_POOL_TIMEOUT_S: Joi.number().integer().min(1).max(60).default(10),
  DB_POOL_LIMIT: Joi.number().integer().min(1).max(50).default(10),
  DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).max(120000).default(15000),
  TX_MAX_WAIT_MS: Joi.number().integer().min(500).max(30000).default(5000),
  TX_TIMEOUT_MS: Joi.number().integer().min(1000).max(60000).default(15000),
  FRONTEND_URL: Joi.string().uri({ scheme: ['http', 'https'] }).when('NODE_ENV', {
    is: 'production',
    then: Joi.string().uri({ scheme: ['https'] }),
  }).required(),
  FRONTEND_ORIGINS: Joi.string().allow('').optional(),
  TRUST_PROXY: Joi.alternatives()
    .try(
      Joi.boolean().truthy('true').falsy('false'),
      Joi.number().integer().min(0).max(5),
      Joi.string().valid('false', 'true', '0', '1', '2', '3', '4', '5'),
    )
    .default('false'),
  REQUEST_BODY_LIMIT: Joi.string().pattern(/^\d+(kb|mb)$/i).default('1mb'),
  JWT_ACCESS_SECRET: Joi.string().min(32).custom(validateJwtSecretStrength, 'JWT secret strength').required(),
  JWT_REFRESH_SECRET: Joi.string()
    .min(32)
    .custom(validateJwtSecretStrength, 'JWT secret strength')
    .invalid(Joi.ref('JWT_ACCESS_SECRET'))
    .required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().pattern(/^\d+[smhd]$/).required(),
  JWT_REFRESH_EXPIRES_IN: Joi.string().pattern(/^\d+[smhd]$/).required(),
  COOKIE_DOMAIN: Joi.string().allow('').optional(),
  COOKIE_SECURE: Joi.boolean().truthy('true').falsy('false').default(false).when('NODE_ENV', {
    is: 'production',
    then: Joi.valid(true).required(),
  }),
  COOKIE_SAMESITE: Joi.string()
    .trim()
    .lowercase()
    .valid('lax', 'strict', 'none')
    .default('lax')
    .when('COOKIE_SECURE', {
      is: true,
      then: Joi.optional(),
      otherwise: Joi.invalid('none').messages({
        'any.invalid': 'COOKIE_SAMESITE=none requires COOKIE_SECURE=true',
      }),
    }),
  REDIS_URL: Joi.string().uri({ scheme: ['redis', 'rediss'] }).allow('').optional(),
  REDIS_PREFIX: Joi.string().pattern(/^[a-zA-Z0-9_-]{1,32}$/).default('massaj'),
  OUTBOX_ENABLED: Joi.boolean().truthy('true').falsy('false').default(true),
  SOCKET_ENABLED: Joi.boolean().truthy('true').falsy('false').default(true),
  THROTTLE_TTL: Joi.number().integer().min(1000).default(60000),
  THROTTLE_LIMIT: Joi.number().integer().min(1).default(100),
  LOGIN_THROTTLE_TTL: Joi.number().integer().min(1000).default(60000),
  LOGIN_THROTTLE_LIMIT: Joi.number().integer().min(1).default(5),
  SMS_ENABLED: Joi.boolean().truthy('true').falsy('false').default(false),
  SMS_TIMEOUT_MS: Joi.number().integer().min(1000).max(30000).default(5000),
  SMS_MAX_RETRIES: Joi.number().integer().min(0).max(5).default(2),
  SMS_PROVIDER: Joi.string().allow('').when('SMS_ENABLED', { is: true, then: Joi.required(), otherwise: Joi.optional() }),
  SMS_API_URL: Joi.string().allow('').when('SMS_ENABLED', { is: true, then: Joi.string().uri().required(), otherwise: Joi.optional() }),
  SMS_API_KEY: Joi.string().allow('').when('SMS_ENABLED', { is: true, then: Joi.required(), otherwise: Joi.optional() }),
  SMS_SENDER: Joi.string().allow('').when('SMS_ENABLED', { is: true, then: Joi.required(), otherwise: Joi.optional() }),
  SUPER_ADMIN_PHONE: Joi.string().when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.optional() }),
  SUPER_ADMIN_PASSWORD: Joi.string().min(12).when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.optional() }),
  SUPER_ADMIN_FULL_NAME: Joi.string().when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.optional() }),
  SWAGGER_ENABLED: Joi.boolean().truthy('true').falsy('false').default(false),
  MAX_ASSIGNMENT_SESSIONS: Joi.number().integer().min(1).max(365).default(100),
}).unknown(true);
