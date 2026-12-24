const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

const MONGO_PROTOCOLS = new Set(['mongodb:', 'mongodb+srv:']);

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host ?? '').trim().toLowerCase());
}

function parsePositiveInteger(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return fallback;
  }

  const value = Number(rawValue);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (received "${rawValue}").`);
  }

  return value;
}

/**
 * Parses a MongoDB connection string into display-safe fields. Credentials are
 * never included in the returned "maskedUri".
 */
export function parseMongoTarget(uri, databaseOverride) {
  if (typeof uri !== 'string' || uri.trim() === '') {
    throw new Error('MONGO_URI is required. Example: mongodb://user:pass@mongodb:27017/stackpulse?authSource=admin');
  }

  let parsed;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new Error('MONGO_URI is not a valid connection string. Check its format and URL-encode special characters in the password.');
  }

  if (!MONGO_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('MONGO_URI must start with mongodb:// or mongodb+srv://.');
  }

  if (!parsed.hostname) {
    throw new Error('MONGO_URI must include a hostname (for Compose, use the service name "mongodb").');
  }

  const port = parsed.port ? Number(parsed.port) : 27017;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`MONGO_URI contains an invalid port: "${parsed.port}".`);
  }

  const pathDatabase = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const database = String(databaseOverride ?? '').trim() || pathDatabase || 'test';
  const authSource = parsed.searchParams.get('authSource') || database;
  const hasCredentials = Boolean(parsed.username || parsed.password);
  const hostForDisplay = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  const credentials = hasCredentials ? '***:***@' : '';
  const maskedUri = `${parsed.protocol}//${credentials}${hostForDisplay}:${port}/${database}?authSource=${encodeURIComponent(authSource)}`;

  return Object.freeze({
    protocol: parsed.protocol.replace(':', ''),
    host: parsed.hostname,
    port,
    database,
    authSource,
    hasCredentials,
    maskedUri,
  });
}

export function loadConfig(env = process.env) {
  const target = parseMongoTarget(env.MONGO_URI, env.MONGO_DATABASE);

  return Object.freeze({
    port: parsePositiveInteger(env.PORT, 5000, 'PORT'),
    nodeEnv: env.NODE_ENV || 'development',
    version: env.APP_VERSION || '1.0.0',
    mongoUri: env.MONGO_URI.trim(),
    mongoDatabase: target.database,
    mongoTarget: target,
    retry: Object.freeze({
      initialDelayMs: parsePositiveInteger(env.RETRY_INITIAL_DELAY_MS, 1000, 'RETRY_INITIAL_DELAY_MS'),
      maxDelayMs: parsePositiveInteger(env.RETRY_MAX_DELAY_MS, 10000, 'RETRY_MAX_DELAY_MS'),
    }),
  });
}
