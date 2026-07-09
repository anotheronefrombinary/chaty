import { EMBEDDING_DIMS } from "@chaty/db";
import { describe, expect, it } from "vitest";
import { EmbeddingsConfigError } from "./errors";
import { createFakeEmbeddingClient, fakeVector } from "./fake";

describe("fake embedding client", () => {
  it("exposes the contract fields", () => {
    const client = createFakeEmbeddingClient({ model: "text-embedding-3-small" });
    expect(client.provider).toBe("fake");
    expect(client.model).toBe("text-embedding-3-small");
    expect(client.dims).toBe(EMBEDDING_DIMS);
  });

  it("returns EMBEDDING_DIMS-length vectors, preserving order", async () => {
    const client = createFakeEmbeddingClient();
    const vectors = await client.embedBatch(["alpha", "bravo", "charlie"]);
    expect(vectors).toHaveLength(3);
    for (const vec of vectors) expect(vec).toHaveLength(EMBEDDING_DIMS);
    // Order: each output must equal the standalone vector of its input.
    expect(vectors[0]).toEqual(fakeVector("alpha"));
    expect(vectors[1]).toEqual(fakeVector("bravo"));
    expect(vectors[2]).toEqual(fakeVector("charlie"));
  });

  it("is deterministic: identical text ⇒ identical vector, across client instances", async () => {
    const a = await createFakeEmbeddingClient().embedBatch(["shipping to Batumi", ""]);
    const b = await createFakeEmbeddingClient().embedBatch(["shipping to Batumi", ""]);
    expect(a).toEqual(b);
  });

  it("gives different texts different vectors", async () => {
    const [a, b] = await createFakeEmbeddingClient().embedBatch(["alpha", "alphb"]);
    expect(a).not.toEqual(b);
  });

  it("produces unit-norm vectors", () => {
    for (const text of ["a", "hello world", "ქართული ტექსტი", ""]) {
      const vec = fakeVector(text);
      const norm = Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0));
      expect(Math.abs(norm - 1)).toBeLessThan(1e-9);
    }
  });

  it("refuses to construct in production without ALLOW_FAKE_EMBEDDINGS=1", () => {
    expect(() => createFakeEmbeddingClient({ env: { NODE_ENV: "production" } })).toThrow(
      EmbeddingsConfigError,
    );
    // The documented pre-provider-key escape hatch.
    expect(() =>
      createFakeEmbeddingClient({ env: { NODE_ENV: "production", ALLOW_FAKE_EMBEDDINGS: "1" } }),
    ).not.toThrow();
  });
});
