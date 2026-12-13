import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { responseContracts, responseSchemas, requestPrimitiveTypes } from './response-contracts.generated';

const errorSchema: SchemaObject = {
  type: 'object',
  required: ['statusCode', 'code', 'message', 'timestamp', 'path', 'requestId'],
  properties: {
    statusCode: { type: 'integer' }, code: { type: 'string' }, message: {},
    timestamp: { type: 'string', format: 'date-time' }, path: { type: 'string' }, requestId: { type: 'string' },
    details: { type: 'array', items: { type: 'string' } }, field: { type: 'string' },
  },
};

/** Documentation only: HTTP payloads, permissions and business logic are unchanged. */
export function completeResponseContracts(document: OpenAPIObject): OpenAPIObject {
  document.components ??= {};
  document.components.schemas = { ...document.components.schemas, ...responseSchemas, ApiErrorResponse: errorSchema };
  for (const [name, kinds] of Object.entries(requestPrimitiveTypes)) {
    const model = document.components.schemas[name];
    if (!model || '$ref' in model) continue;
    for (const [field, kind] of Object.entries(kinds)) {
      const property = model.properties?.[field];
      if (property && !('$ref' in property) && property.type === 'object' && !property.properties) property.type = kind;
    }
  }
  for (const item of Object.values(document.paths)) {
    for (const verb of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const) {
      const operation = item[verb];
      if (!operation?.operationId) continue;
      const contract = responseContracts[operation.operationId];
      if (!contract) throw new Error(`Missing response contract for ${operation.operationId}`);
      for (const status of Object.keys(operation.responses)) if (/^2/.test(status) && Number(status) !== contract.status) delete operation.responses[status];
      operation.responses[contract.status] = {
        description: contract.status === 410 ? 'Retired endpoint.' : 'Successful response.',
        ...(contract.schema ? { content: { 'application/json': { schema: contract.schema } } } : {}),
      };
      if (contract.roles) Object.assign(operation, { 'x-roles': contract.roles });
      for (const parameter of operation.parameters || []) {
        if ('$ref' in parameter || parameter.in !== 'query' || !['page', 'limit'].includes(parameter.name)) continue;
        const old = parameter.schema as SchemaObject | undefined;
        parameter.schema = { ...old, type: 'integer', minimum: 1 };
        delete parameter.schema.allOf;
      }
      // Public authentication routes can reject credentials/refresh origins too.
      for (const status of [400, 401, 403, 404, 409, 410, 413, 422, 429, 500, 503]) {
        const existing = operation.responses[status];
        operation.responses[status] = { description: existing && 'description' in existing ? existing.description : 'Request rejected; inspect code and requestId.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiErrorResponse' } } } };
      }
    }
  }
  return document;
}

export function createApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle("Children's Massage & Rehabilitation CRM API")
    .setVersion('1.0.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'bearer')
    .addCookieAuth('refresh_token', { type: 'apiKey', in: 'cookie', name: 'refresh_token' })
    .build();
  return completeResponseContracts(SwaggerModule.createDocument(app, config));
}
