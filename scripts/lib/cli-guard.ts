export interface GuardedCliConfig {
  apply: boolean;
  dryRun: boolean;
  databaseUrl: string;
  databaseName: string;
  host: string;
  flags: Map<string, string | boolean>;
}

const PRODUCTION_NAME_PATTERN = /(?:^|[-_.])(prod|production|live|main)(?:$|[-_.])|prod/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseCliFlags(argv: readonly string[]): Map<string, string | boolean> {
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token || !token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags.set(key, val);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return flags;
}

export function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value.trim() : undefined;
}

export function assertUuid(value: string | undefined, flagName: string): string {
  if (!value || !UUID_PATTERN.test(value)) {
    throw new Error(`Missing or invalid UUID for --${flagName}`);
  }
  return value;
}

export function assertSafeCliTarget(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): GuardedCliConfig {
  const flags = parseCliFlags(argv);
  const applyFlag = flags.get('apply') === true;
  const dryRunFlag = flags.get('dry-run') === true;
  if (applyFlag && dryRunFlag) {
    throw new Error('Cannot pass both --apply and --dry-run');
  }

  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production' || PRODUCTION_NAME_PATTERN.test(nodeEnv)) {
    throw new Error(`Refusing to run backfill CLI when NODE_ENV="${env.NODE_ENV}"`);
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL');
  }

  if (parsedUrl.protocol !== 'postgresql:' && parsedUrl.protocol !== 'postgres:') {
    throw new Error(`Unsupported database protocol: ${parsedUrl.protocol}`);
  }

  const host = parsedUrl.hostname;
  const databaseName = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ''));
  if (!host || !databaseName) {
    throw new Error('DATABASE_URL must contain both hostname and database name');
  }

  if (PRODUCTION_NAME_PATTERN.test(databaseName) || databaseName.toLowerCase() === 'postgres') {
    throw new Error(`Refusing target database name "${databaseName}" due to production safety guard`);
  }
  if (PRODUCTION_NAME_PATTERN.test(host)) {
    throw new Error(`Refusing target hostname "${host}" due to production safety guard`);
  }

  const confirmDb = getStringFlag(flags, 'confirm-db');
  const confirmHost = getStringFlag(flags, 'confirm-host');
  if (!confirmDb || confirmDb !== databaseName) {
    throw new Error(
      `Database confirmation mismatch: pass --confirm-db=${databaseName} to match target DATABASE_URL`,
    );
  }
  if (!confirmHost || confirmHost !== host) {
    throw new Error(
      `Host confirmation mismatch: pass --confirm-host=${host} to match target DATABASE_URL`,
    );
  }

  return {
    apply: applyFlag,
    dryRun: !applyFlag,
    databaseUrl,
    databaseName,
    host,
    flags,
  };
}
