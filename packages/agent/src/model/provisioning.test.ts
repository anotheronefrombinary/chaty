import { afterEach, describe, expect, it } from "vitest";
import { startMockAdminServer, okKey, type MockAdminServer } from "./mock-litellm-admin";
import {
  DEFAULT_KEY_BUDGET_USD,
  ensureTenantKey,
  provisionTenantKey,
} from "./provisioning";

const TENANT = "11111111-1111-4111-8111-111111111111";
let server: MockAdminServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("provisionTenantKey — happy path against a node:http mock admin server", () => {
  it("POSTs /key/generate with the master-key auth, model allowlist and alias; returns the key", async () => {
    server = await startMockAdminServer(() => okKey("sk-tenant-xyz"));
    const key = await provisionTenantKey(TENANT, {
      models: ["gpt-4o-mini", "gpt-4o"],
      baseUrl: server.baseUrl,
      masterKey: "sk-master",
    });

    expect(key).toBe("sk-tenant-xyz");
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/key/generate");
    expect(req.authorization).toBe("Bearer sk-master");
    expect(req.contentType).toContain("application/json");
    const body = req.body as Record<string, unknown>;
    expect(body.models).toEqual(["gpt-4o-mini", "gpt-4o"]);
    expect(body.key_alias).toBe(`tenant-${TENANT}`);
    expect(body.metadata).toEqual({ tenant_id: TENANT });
    expect(body.max_budget).toBe(DEFAULT_KEY_BUDGET_USD);
  });

  it("passes an explicit max_budget through", async () => {
    server = await startMockAdminServer(() => okKey());
    await provisionTenantKey(TENANT, {
      models: ["gpt-4o-mini"],
      baseUrl: server.baseUrl,
      masterKey: "sk-master",
      maxBudget: 42,
    });
    expect((server.requests[0]!.body as Record<string, unknown>).max_budget).toBe(42);
  });
});

describe("provisionTenantKey — resilience (never throws, fails closed to null)", () => {
  it("returns null when base URL or master key is missing", async () => {
    await expect(
      provisionTenantKey(TENANT, { models: [], env: {} }),
    ).resolves.toBeNull();
  });

  it("returns null on a non-2xx admin response", async () => {
    server = await startMockAdminServer(() => ({ status: 400, json: { error: "bad" } }));
    await expect(
      provisionTenantKey(TENANT, { models: [], baseUrl: server.baseUrl, masterKey: "sk-master" }),
    ).resolves.toBeNull();
  });

  it("returns null when the response has no key field", async () => {
    server = await startMockAdminServer(() => ({ status: 200, json: { not_a_key: true } }));
    await expect(
      provisionTenantKey(TENANT, { models: [], baseUrl: server.baseUrl, masterKey: "sk-master" }),
    ).resolves.toBeNull();
  });

  it("returns null when the proxy is unreachable (the current keyless state)", async () => {
    const dead = await startMockAdminServer();
    const baseUrl = dead.baseUrl;
    await dead.close(); // free the port → connection refused
    await expect(
      provisionTenantKey(TENANT, {
        models: ["gpt-4o-mini"],
        baseUrl,
        masterKey: "sk-master",
        timeoutMs: 1_000,
      }),
    ).resolves.toBeNull();
  });
});

describe("ensureTenantKey — keyless / non-litellm short-circuits (no DB, no network)", () => {
  it("returns null under the mock provider (nothing to provision)", async () => {
    await expect(
      ensureTenantKey(TENANT, { env: { MODEL_PROVIDER: "mock" } }),
    ).resolves.toBeNull();
  });

  it("returns null for the litellm provider when admin config is absent", async () => {
    await expect(
      ensureTenantKey(TENANT, { env: { MODEL_PROVIDER: "litellm" } }),
    ).resolves.toBeNull();
  });
});
