type PoolEnvironment = Readonly<Record<string, string | undefined>>;

export interface PostgresPoolSettings {
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
}

function integerSetting(
  env: PoolEnvironment,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Process-local PostgreSQL pool limits, validated before connections open. */
export function postgresPoolSettings(env: PoolEnvironment = process.env): PostgresPoolSettings {
  return {
    max: integerSetting(env, "FORGE_DB_POOL_MAX", 20, 1, 100),
    idleTimeoutMillis: integerSetting(env, "FORGE_DB_IDLE_TIMEOUT_MS", 30_000, 1_000, 600_000),
    connectionTimeoutMillis: integerSetting(env, "FORGE_DB_CONNECTION_TIMEOUT_MS", 10_000, 100, 120_000),
  };
}
