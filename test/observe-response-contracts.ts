import Ajv from 'ajv';
import type { NextFunction, Request, Response } from 'express';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { createApiDocument } from '../src/common/openapi/document';
import { writeFileSync } from 'fs';

/** Validates serialized real HTTP responses; records schema paths, never values/tokens. */
export function observeResponseContracts(app: INestApplication) {
  const errors: string[] = [];
  const checked = new Set<string>();
  let document: OpenAPIObject;
  let routes: Array<{ path: string; pattern: RegExp }> = [];
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const validators = new Map<string, ReturnType<Ajv['compile']>>();
  function match(req: Request) {
    const route = routes.find(candidate => candidate.pattern.test(req.path) &&
      (document.paths[candidate.path] as Record<string, any>)[req.method.toLowerCase()]);
    return route && { path: route.path, operation: (document.paths[route.path] as Record<string, any>)[req.method.toLowerCase()] };
  }
  function record(key: string, invalid = false) {
    const firstObservation = !checked.has(key);
    checked.add(key);
    if (process.env.MASSAJ_CONTRACT_EVIDENCE && (firstObservation || invalid)) writeFileSync(process.env.MASSAJ_CONTRACT_EVIDENCE,
      JSON.stringify({ checked: [...checked].sort(), errors }, null, 2));
  }
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.on('finish', () => {
      if (res.statusCode !== 204 || !document) return;
      const matched = match(req);
      if (!matched) return;
      const key = `${req.method} ${matched.path} 204`;
      const response = matched.operation.responses[204];
      const invalid = !response || Boolean(response.content);
      if (invalid) errors.push(`${key}: empty response contract missing or declares content`);
      record(key, invalid);
    });
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      if (document) {
        const matched = match(req);
        const operation = matched?.operation;
        if (operation) {
          const key = `${req.method} ${matched!.path} ${res.statusCode}`;
          const schema = operation.responses[res.statusCode]?.content?.['application/json']?.schema;
          if (!schema) errors.push(`${key}: response schema missing`);
          else {
            // Reuse the shared error validator across the entire RBAC matrix.
            const schemaKey = JSON.stringify(schema);
            let validate = validators.get(schemaKey);
            if (!validate) {
              validate = ajv.compile({ ...schema, components: document.components });
              validators.set(schemaKey, validate);
            }
            const valid = validate(JSON.parse(JSON.stringify(body)));
            if (!valid) errors.push(`${key}: ${ajv.errorsText(validate.errors)}`);
            record(key, !valid);
          }
        }
      }
      return json(body);
    };
    next();
  });
  return {
    errors, checked,
    initialize() {
      document = createApiDocument(app);
      routes = Object.keys(document.paths)
        .sort((a, b) => (a.match(/\{/g)?.length || 0) - (b.match(/\{/g)?.length || 0))
        .map(route => ({ path: route, pattern: new RegExp('^' + route.replace(/\{[^}]+\}/g, '[^/]+') + '$') }));
      return document;
    },
  };
}
