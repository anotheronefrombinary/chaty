/**
 * Pool tuning resolution (packages/db/src/index.ts). Pure — no DB connection is
 * opened by poolTuningFor, so these run without DATABASE_URL. Guards the sizing
 * defaults and the env overrides the web+worker tiers rely on, and the rule that
 * statement_timeout caps ONLY the RLS-bound app pool (migrations/ops stay
 * uncapped so long DDL / cross-tenant sweeps are not killed mid-flight).
 */
import { describe, expect, it } from "vitest";
import { poolTuningFor } from "./index";

describe("poolTuningFor — defaults", () => {
  it("uses production-safe defaults and caps only the app pool's statement_timeout", () => {
    const empty: Record<string, string | undefined> = {};
    const app = poolTuningFor("DATABASE_URL", empty);
    expect(app).toEqual({
      max: 10,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
    });

    // Admin (migrations) + ops (cross-tenant sweeps) get the same pool sizing but
    // NO statement_timeout — a long CREATE INDEX or reconciliation must not abort.
    for (const role of ["DATABASE_URL_ADMIN", "DATABASE_URL_OPS"] as const) {
      expect(poolTuningFor(role, empty).statementTimeoutMs).toBeUndefined();
    }
  });
});

describe("poolTuningFor — env overrides", () => {
  it("reads DB_POOL_MAX / timeouts / statement timeout from env", () => {
    const env: Record<string, string | undefined> = {
      DB_POOL_MAX: "40",
      DB_POOL_CONNECTION_TIMEOUT_MS: "2500",
      DB_POOL_IDLE_TIMEOUT_MS: "5000",
      DB_STATEMENT_TIMEOUT_MS: "8000",
    };
    expect(poolTuningFor("DATABASE_URL", env)).toEqual({
      max: 40,
      connectionTimeoutMillis: 2500,
      idleTimeoutMillis: 5000,
      statementTimeoutMs: 8000,
    });
  });

  it("DB_STATEMENT_TIMEOUT_MS=0 disables the app-pool statement cap", () => {
    expect(
      poolTuningFor("DATABASE_URL", { DB_STATEMENT_TIMEOUT_MS: "0" }).statementTimeoutMs,
    ).toBeUndefined();
  });

  it("falls back to defaults on blank / non-numeric / non-positive max", () => {
    expect(poolTuningFor("DATABASE_URL", { DB_POOL_MAX: "" }).max).toBe(10);
    expect(poolTuningFor("DATABASE_URL", { DB_POOL_MAX: "oops" }).max).toBe(10);
    expect(poolTuningFor("DATABASE_URL", { DB_POOL_MAX: "0" }).max).toBe(10);
    // A blank connection timeout falls back; 0 is a legitimate "wait forever".
    expect(poolTuningFor("DATABASE_URL", { DB_POOL_CONNECTION_TIMEOUT_MS: "" }).connectionTimeoutMillis).toBe(10_000);
    expect(poolTuningFor("DATABASE_URL", { DB_POOL_CONNECTION_TIMEOUT_MS: "0" }).connectionTimeoutMillis).toBe(0);
  });
});
