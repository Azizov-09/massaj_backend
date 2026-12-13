// Derive documentation from real controller return types, without executing API mutations.
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const program = ts.createProgram(parsed.fileNames, { ...parsed.options, incremental: false });
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) {
  throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: file => file, getCurrentDirectory: () => root, getNewLine: () => '\n',
  }));
}
const checker = program.getTypeChecker();
const schemas = {};
const contracts = {};
const requestPrimitiveTypes = {};
const seen = new Map();
const incomplete = new Set();
let counter = 0;
function schema(type, label) {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) { incomplete.add(label); return {}; }
  if (type.flags & ts.TypeFlags.StringLiteral) return { type: 'string', enum: [type.value] };
  if (type.flags & ts.TypeFlags.NumberLiteral) return { type: 'number', enum: [type.value] };
  if (type.flags & ts.TypeFlags.StringLike) return { type: 'string' };
  if (type.flags & ts.TypeFlags.NumberLike) return { type: 'number' };
  if (type.flags & ts.TypeFlags.BooleanLike) return { type: 'boolean' };
  if (type.flags & ts.TypeFlags.BigIntLike) throw new Error(`Unserialized bigint response: ${label}`);
  if (type.flags & ts.TypeFlags.Null) return { type: 'string', nullable: true, enum: [null] };
  if (type.isUnion()) {
    const meaningful = type.types.filter(t => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never)));
    const nullable = meaningful.length !== type.types.filter(t => !(t.flags & ts.TypeFlags.Undefined)).length;
    if (!meaningful.length) return { type: 'string', nullable: true, enum: [null] };
    if (meaningful.every(t => t.flags & ts.TypeFlags.StringLiteral)) return { type: 'string', enum: [...new Set(meaningful.map(t => t.value)), ...(nullable ? [null] : [])], ...(nullable ? { nullable: true } : {}) };
    if (meaningful.every(t => t.flags & ts.TypeFlags.BooleanLike)) return { type: 'boolean', ...(nullable ? { nullable: true } : {}) };
    const alternatives = meaningful.map(t => schema(t, label));
    if (nullable) alternatives.push({ type: 'string', nullable: true, enum: [null] });
    return alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives };
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) return { type: 'array', items: schema(checker.getTypeArguments(type)[0], label + 'Item') };
  if (type.getSymbol()?.name === 'Date') return { type: 'string', format: 'date-time' };
  if (seen.has(type)) return { $ref: '#/components/schemas/' + seen.get(type) };
  const name = label.replace(/[^a-zA-Z0-9_]/g, '_') + '_' + (++counter);
  seen.set(type, name);
  const result = { type: 'object', properties: {}, required: [] };
  schemas[name] = result;
  for (const property of checker.getPropertiesOfType(type)) {
    if (property.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.Function)) continue;
    const node = property.valueDeclaration || property.declarations?.[0];
    // Prisma's mapped result properties can have no AST declaration. Resolve them
    // from the instantiated containing type instead of silently omitting fields.
    const value = checker.getTypeOfPropertyOfType(type, property.name) || (node && checker.getTypeOfSymbolAtLocation(property, node));
    if (!value) { incomplete.add(label + '.' + property.name); continue; }
    result.properties[property.name] = schema(value, property.name);
    if (!(property.flags & ts.SymbolFlags.Optional) && !(value.isUnion() && value.types.some(t => t.flags & ts.TypeFlags.Undefined))) result.required.push(property.name);
  }
  const index = checker.getIndexTypeOfType(type, ts.IndexKind.String);
  if (index) result.additionalProperties = schema(index, label + 'Value');
  if (!result.required.length) delete result.required;
  return { $ref: '#/components/schemas/' + name };
}
function decorators(node) {
  return (ts.getDecorators(node) || []).map(d => d.expression).filter(ts.isCallExpression);
}
function decorator(node, name) { return decorators(node).find(d => d.expression.getText() === name); }
function roles(node) { return decorator(node, 'Roles')?.arguments.map(a => a.getText().replace(/^Role\./, '')); }
for (const source of program.getSourceFiles()) {
  if (!/(?:\.controller|\.dto)\.ts$/.test(source.fileName)) continue;
  for (const node of source.statements) {
    if (!ts.isClassDeclaration(node) || !node.name || decorator(node, 'ApiExcludeController')) continue;
    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member) || !member.name) continue;
      const value = checker.getNonNullableType(checker.getTypeAtLocation(member));
      const parts = value.isUnion() ? value.types : [value];
      const kind = parts.every(t => t.flags & ts.TypeFlags.NumberLike) ? 'number'
        : parts.every(t => t.flags & ts.TypeFlags.StringLike) ? 'string'
        : parts.every(t => t.flags & ts.TypeFlags.BooleanLike) ? 'boolean' : undefined;
      if (kind) (requestPrimitiveTypes[node.name.text] ||= {})[member.name.getText(source)] = kind;
    }
    for (const method of node.members) {
      if (!ts.isMethodDeclaration(method) || !method.name) continue;
      const verb = decorators(method).find(d => ['Get', 'Post', 'Patch', 'Put', 'Delete', 'Head', 'Options', 'All'].includes(d.expression.getText()));
      if (!verb) continue;
      const id = `${node.name.text}_${method.name.getText(source)}`;
      const type = checker.getAwaitedType(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(method)));
      const retired = Boolean(type.flags & ts.TypeFlags.Never) || Boolean(method.body?.statements.some(s => ts.isThrowStatement(s) && s.expression?.getText(source).startsWith('new GoneException(')));
      const statusNode = decorator(method, 'HttpCode')?.arguments[0];
      const statusType = statusNode && checker.getTypeAtLocation(statusNode);
      const explicitStatus = statusNode && (ts.isNumericLiteral(statusNode) ? Number(statusNode.text)
        : checker.getConstantValue(statusNode) ?? statusType?.value);
      const status = retired ? 410 : explicitStatus || (verb.expression.getText() === 'Post' ? 201 : 200);
      contracts[id] = { status, public: Boolean(decorator(method, 'Public')), ...(roles(method) || roles(node) ? { roles: roles(method) || roles(node) } : {}),
        ...(status !== 204 && !retired && !(type.flags & ts.TypeFlags.Void) ? { schema: schema(type, id + 'Response') } : {}) };
    }
  }
}
const target = path.join(root, 'src/common/openapi/response-contracts.generated.ts');
const output = '// Generated by scripts/generate-response-contracts.cjs; edit controller/service types, then regenerate.\n' +
  "import type { SchemaObject, ReferenceObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';\n" +
  'export interface ResponseContract { status: number; public: boolean; roles?: string[]; schema?: SchemaObject | ReferenceObject; }\n' +
  `export const responseContracts: Record<string, ResponseContract> = ${JSON.stringify(contracts, null, 2)};\n` +
  `export const responseSchemas: Record<string, SchemaObject> = ${JSON.stringify(schemas, null, 2)};\n` +
  `export const requestPrimitiveTypes: Record<string, Record<string, string>> = ${JSON.stringify(requestPrimitiveTypes, null, 2)};\n`;
fs.mkdirSync(path.dirname(target), { recursive: true });
if (process.argv.includes('--check')) {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== output) throw new Error('Response contracts are stale; run npm run openapi:generate');
} else fs.writeFileSync(target, output);
console.log(`Response contracts: ${Object.keys(contracts).length} operations; ${Object.keys(schemas).length} component schemas.`);
if (incomplete.size) console.log('Unconstrained JSON/unknown fields (not invented): ' + [...incomplete].join(', '));
