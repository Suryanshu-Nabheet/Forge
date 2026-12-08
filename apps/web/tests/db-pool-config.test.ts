import { describe, expect, it } from "vitest";
import { postgresPoolSettings } from "../../../packages/db/src/pool-config";

describe("PostgreSQL pool settings", () => {
  it("uses documented defaults and ignores empty environment values", () => {
    expect(postgresPoolSettings({})).toEqual({
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    expect(postgresPoolSettings({ FORGE_DB_POOL_MAX: "" }).max).toBe(20);
  });

  it("accepts valid per-process bounds", () => {
    expect(postgresPoolSettings({
      FORGE_DB_POOL_MAX: "100",
      FORGE_DB_IDLE_TIMEOUT_MS: "1000",
      FORGE_DB_CONNECTION_TIMEOUT_MS: "120000",
    })).toEqual({
      max: 100,
      idleTimeoutMillis: 1_000,
      connectionTimeoutMillis: 120_000,
    });
  });

  it("rejects malformed and out-of-range settings with the setting name", () => {
    const invalid: Array<Record<string, string>> = [
      { FORGE_DB_POOL_MAX: "0" },
      { FORGE_DB_POOL_MAX: "101" },
      { FORGE_DB_POOL_MAX: "2.5" },
      { FORGE_DB_POOL_MAX: "1e2" },
      { FORGE_DB_IDLE_TIMEOUT_MS: "999" },
      { FORGE_DB_IDLE_TIMEOUT_MS: "600001" },
      { FORGE_DB_CONNECTION_TIMEOUT_MS: "99" },
      { FORGE_DB_CONNECTION_TIMEOUT_MS: "120001" },
    ];

    for (const env of invalid) {
      const setting = Object.keys(env)[0]!;
      expect(() => postgresPoolSettings(env)).toThrow(setting);
    }
  });
});
