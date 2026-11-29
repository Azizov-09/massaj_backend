const { createHash } = require('node:crypto');

async function legacyGoalsFingerprint(client) {
  const schema = (await client.query('SELECT current_schema() AS name')).rows[0].name;
  const archive = `${schema}_legacy_goals`;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema) || Buffer.byteLength(archive) > 63) {
    throw new Error('LEGACY_GOALS_BLOCKED: unsupported archive schema identifier');
  }
  const relations = (await client.query(`SELECT to_regclass($1) IS NOT NULL AS source,
    to_regclass($2) IS NOT NULL AS archive`, [`"${schema}"."Goal"`, `"${archive}"."Goal"`])).rows[0];
  if (relations.source && relations.archive) {
    throw new Error('LEGACY_GOALS_BLOCKED: both source and archive exist');
  }
  const location = relations.source ? schema : relations.archive ? archive : null;
  const rows = location
    ? (await client.query(`SELECT to_jsonb(g) AS row FROM "${location}"."Goal" g ORDER BY "id"`)).rows
    : [];
  return { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
}

module.exports = { legacyGoalsFingerprint };
