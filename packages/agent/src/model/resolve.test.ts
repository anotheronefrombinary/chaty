import { describe, expect, it } from "vitest";
import { getModelEnvConfig, parseAllowlist } from "./config";
import { ModelConfigError, ModelKeyMissingError } from "./errors";
import { getModelProvider } from "./index";

const MOCK_ENV = {
  MODEL_PROVIDER: "mock",
  DEFAULT_MODEL: "gpt-4o-mini",
  MODEL_ALLOWLIST: "gpt-4o-mini,gpt-4o",
  NODE_ENV: "test",
} as const;

const LITELLM_ENV = {
  MODEL_PROVIDER: "litellm",
  DEFAULT_MODEL: "gpt-4o-mini",
  MODEL_ALLOWLIST: "gpt-4o-mini,gpt-4o",
  LITELLM_BASE_URL: "http://127.0.0.1:4000",
  LITELLM_MASTER_KEY: "sk-master",
  NODE_ENV: "test",
} as const;

describe("parseAllowlist / getModelEnvConfig", () => {
  it("splits, trims, de-dupes, and preserves order", () => {
    expect(parseAllowlist(" a , b ,a, ,c ")).toEqual(["a", "b", "c"]);
  });

  it("always folds DEFAULT_MODEL into the effective allowlist", () => {
    const config = getModelEnvConfig({
      MODEL_PROVIDER: "mock",
      DEFAULT_MODEL: "gpt-4o-mini",
      MODEL_ALLOWLIST: "gpt-4o", // default absent on purpose
    });
    expect(config.allowlist).toContain("gpt-4o-mini");
  });

  it("throws on invalid config and on litellm without a base URL", () => {
    expect(() => getModelProvider({})).toThrow(ModelConfigError);
    expect(() =>
      getModelProvider({ MODEL_PROVIDER: "litellm", DEFAULT_MODEL: "x", MODEL_ALLOWLIST: "x" }),
    ).toThrow(ModelConfigError);
  });
});

describe("resolveModel — allowlist (§5.4)", () => {
  const mp = getModelProvider(MOCK_ENV);

  it("uses an allowlisted tenant model", () => {
    expect(mp.resolveModel({ tenantModel: "gpt-4o" }).modelId).toBe("gpt-4o");
  });

  it("falls back to DEFAULT_MODEL for an unknown / absent tenant model", () => {
    expect(mp.resolveModel({ tenantModel: "frontier-x" }).modelId).toBe("gpt-4o-mini");
    expect(mp.resolveModel({ tenantModel: null }).modelId).toBe("gpt-4o-mini");
    expect(mp.resolveModel({}).modelId).toBe("gpt-4o-mini");
  });

  it("returns a v2 mock model under MODEL_PROVIDER=mock (no key needed)", () => {
    const handle = mp.resolveModel({ tenantModel: "gpt-4o" });
    expect(handle.provider).toBe("mock");
    expect(handle.model.specificationVersion).toBe("v2");
  });
});

describe("resolveModel — litellm fail-closed key routing (§5.4)", () => {
  const mp = getModelProvider(LITELLM_ENV);

  it("throws ModelKeyMissingError when the tenant key is null/empty (never the master key)", () => {
    expect(() => mp.resolveModel({ tenantModel: "gpt-4o", litellmKey: null })).toThrow(
      ModelKeyMissingError,
    );
    expect(() => mp.resolveModel({ tenantModel: "gpt-4o", litellmKey: "" })).toThrow(
      ModelKeyMissingError,
    );
    expect(() => mp.resolveModel({ tenantModel: "gpt-4o" })).toThrow(ModelKeyMissingError);
  });

  it("builds a litellm model from the tenant virtual key", () => {
    const handle = mp.resolveModel({ tenantModel: "gpt-4o", litellmKey: "sk-tenant-abc" });
    expect(handle.provider).toBe("litellm");
    expect(handle.modelId).toBe("gpt-4o");
    // @ai-sdk/openai-compatible@3 emits a v4 model
    expect(handle.model.specificationVersion).toBe("v4");
    expect(handle.model.modelId).toBe("gpt-4o");
  });
});

describe("internalModel — master key path (§5.4/§14.2)", () => {
  it("uses DEFAULT_MODEL by default and an allowlisted override otherwise (mock)", () => {
    const mp = getModelProvider(MOCK_ENV);
    expect(mp.internalModel().modelId).toBe("gpt-4o-mini");
    expect(mp.internalModel("gpt-4o").modelId).toBe("gpt-4o");
    expect(mp.internalModel("frontier-x").modelId).toBe("gpt-4o-mini");
  });

  it("builds a litellm internal model on the master key", () => {
    const handle = getModelProvider(LITELLM_ENV).internalModel();
    expect(handle.provider).toBe("litellm");
    expect(handle.model.specificationVersion).toBe("v4");
  });

  it("throws when the litellm master key is absent", () => {
    const mp = getModelProvider({
      MODEL_PROVIDER: "litellm",
      DEFAULT_MODEL: "gpt-4o-mini",
      MODEL_ALLOWLIST: "gpt-4o-mini",
      LITELLM_BASE_URL: "http://127.0.0.1:4000",
    });
    expect(() => mp.internalModel()).toThrow(ModelConfigError);
  });
});
