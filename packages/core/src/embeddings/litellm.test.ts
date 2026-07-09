import { EMBEDDING_DIMS } from "@chaty/db";
import { afterEach, describe, expect, it } from "vitest";
import { EmbeddingDimsMismatchError, EmbeddingsRequestError } from "./errors";
import { createLiteLLMEmbeddingClient, type LiteLLMEmbeddingOptions } from "./litellm";
import {
  okResponse,
  startMockEmbeddingsServer,
  type MockEmbeddingsServer,
} from "./mock-server";

let mock: MockEmbeddingsServer | undefined;

afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function makeClient(baseUrl: string, overrides: Partial<LiteLLMEmbeddingOptions> = {}) {
  return createLiteLLMEmbeddingClient({
    baseUrl,
    masterKey: "test-master-key",
    model: "test-model",
    retryBaseDelayMs: 1,
    ...overrides,
  });
}

// ~15 estimated tokens of plain words (each a single cl100k token).
const FIFTEEN_WORDS =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen";

describe("litellm embedding client", () => {
  it("batches to ≤96 texts per request and preserves order across batches", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    const client = makeClient(`${mock.baseUrl}/`); // trailing slash must not double up
    const texts = Array.from({ length: 200 }, (_, i) => `t${i}`);

    const vectors = await client.embedBatch(texts);

    expect(mock.requests.map((r) => r.body.input.length)).toEqual([96, 96, 8]);
    expect(mock.requests[0]?.url).toBe("/v1/embeddings");
    expect(mock.requests[0]?.authorization).toBe("Bearer test-master-key");
    expect(mock.requests[0]?.body.model).toBe("test-model");
    // Concatenated batch inputs must be the original sequence.
    expect(mock.requests.flatMap((r) => r.body.input)).toEqual(texts);
    // The mock reverses each response's data[] — only index-based re-slotting
    // can get this right: vector i carries id i in component 0.
    expect(vectors).toHaveLength(200);
    vectors.forEach((vec, i) => {
      expect(vec).toHaveLength(EMBEDDING_DIMS);
      expect(vec[0]).toBe(i);
    });
  });

  it("splits batches by the estimated token budget", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    // Each text ≈ 17 tokens; two together blow a 20-token budget.
    const client = makeClient(mock.baseUrl, { maxBatchTokens: 20 });
    const texts = Array.from({ length: 4 }, (_, i) => `v${i} ${FIFTEEN_WORDS}`);

    const vectors = await client.embedBatch(texts);

    expect(mock.requests.map((r) => r.body.input.length)).toEqual([1, 1, 1, 1]);
    expect(vectors.map((vec) => vec[0])).toEqual([0, 1, 2, 3]);
  });

  it("sends a single over-budget text alone instead of dropping it", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    const client = makeClient(mock.baseUrl, { maxBatchTokens: 5 });
    const texts = [`v0 ${FIFTEEN_WORDS}`, "v1", "v2"];

    const vectors = await client.embedBatch(texts);

    expect(mock.requests.map((r) => r.body.input.length)).toEqual([1, 2]);
    expect(mock.requests[0]?.body.input).toEqual([texts[0]]);
    expect(vectors.map((vec) => vec[0])).toEqual([0, 1, 2]);
  });

  it("retries on 429 (honoring numeric Retry-After) and succeeds", async () => {
    mock = await startMockEmbeddingsServer((req, index) =>
      index === 0 ? { status: 429, headers: { "retry-after": "0" } } : okResponse(req.body.input),
    );
    const client = makeClient(mock.baseUrl, { numRetries: 2 });

    const vectors = await client.embedBatch(["t7"]);

    expect(mock.requests).toHaveLength(2);
    expect(vectors[0]?.[0]).toBe(7);
  });

  it("retries on 5xx and succeeds", async () => {
    mock = await startMockEmbeddingsServer((req, index) =>
      index === 0 ? { status: 503 } : okResponse(req.body.input),
    );
    const client = makeClient(mock.baseUrl, { numRetries: 2 });

    const vectors = await client.embedBatch(["t3"]);

    expect(mock.requests).toHaveLength(2);
    expect(vectors[0]?.[0]).toBe(3);
  });

  it("gives up after numRetries on persistent 429", async () => {
    mock = await startMockEmbeddingsServer(() => ({ status: 429 }));
    const client = makeClient(mock.baseUrl, { numRetries: 1 });

    const error = await client.embedBatch(["t1"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingsRequestError);
    expect((error as EmbeddingsRequestError).status).toBe(429);
    expect((error as EmbeddingsRequestError).attempts).toBe(2);
    expect(mock.requests).toHaveLength(2);
  });

  it("does NOT retry non-retryable 4xx", async () => {
    mock = await startMockEmbeddingsServer(() => ({ status: 400 }));
    const client = makeClient(mock.baseUrl, { numRetries: 3 });

    const error = await client.embedBatch(["t1"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingsRequestError);
    expect((error as EmbeddingsRequestError).status).toBe(400);
    expect(mock.requests).toHaveLength(1);
  });

  it("asserts dims on every response and does NOT retry a mismatch", async () => {
    mock = await startMockEmbeddingsServer((req) => ({
      status: 200,
      json: {
        data: req.body.input.map((_, index) => ({ index, embedding: [1, 2, 3] })),
      },
    }));
    const client = makeClient(mock.baseUrl, { numRetries: 3 });

    const error = await client.embedBatch(["t1"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingDimsMismatchError);
    expect((error as EmbeddingDimsMismatchError).expected).toBe(EMBEDDING_DIMS);
    expect((error as EmbeddingDimsMismatchError).actual).toBe(3);
    expect(mock.requests).toHaveLength(1);
  });

  it("rejects malformed response bodies", async () => {
    mock = await startMockEmbeddingsServer(() => ({ status: 200, json: { data: "nope" } }));
    const client = makeClient(mock.baseUrl);

    await expect(client.embedBatch(["t1"])).rejects.toBeInstanceOf(EmbeddingsRequestError);
  });

  it("times out hung requests", async () => {
    mock = await startMockEmbeddingsServer(() => "hang");
    const client = makeClient(mock.baseUrl, { timeoutMs: 100, numRetries: 0 });

    const error = await client.embedBatch(["t1"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmbeddingsRequestError);
    expect((error as EmbeddingsRequestError).status).toBeUndefined();
  });

  it("returns [] for empty input without any request", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    const client = makeClient(mock.baseUrl);

    await expect(client.embedBatch([])).resolves.toEqual([]);
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects empty-string inputs before calling the provider", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    const client = makeClient(mock.baseUrl);

    await expect(client.embedBatch(["t1", "   "])).rejects.toBeInstanceOf(EmbeddingsRequestError);
    expect(mock.requests).toHaveLength(0);
  });
});
