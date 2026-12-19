const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export function assertSafeTestDatabaseUrl(
  rawUrl: string | undefined = process.env.DATABASE_URL,
): URL {
  if (!rawUrl || rawUrl.trim() === '') {
    throw new Error('DATABASE_URL is required before running test or load scripts.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }

  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing to run against non-local database host "${parsed.hostname}". Only localhost or 127.0.0.1 is allowed.`,
    );
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run against database "${dbName}". Database name must end with "_test".`,
    );
  }

  return parsed;
}

export function assertSafeTestRedisHost(
  host: string | undefined = process.env.REDIS_HOST,
): void {
  if (!host || !ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to flush Redis on non-local host "${host ?? ''}". Only localhost or 127.0.0.1 is allowed.`,
    );
  }
}
