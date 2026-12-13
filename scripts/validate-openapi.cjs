const { readFileSync } = require('node:fs');

async function main() {
  const { default: SwaggerParser } = await import('@apidevtools/swagger-parser');
  const document = JSON.parse(readFileSync(0, 'utf8'));
  await SwaggerParser.validate(document);
  console.log('OpenAPI schema and references: PASS');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
