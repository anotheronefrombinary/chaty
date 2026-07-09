import { EMBEDDING_DIMS } from "@chaty/db";
import { afterEach, describe, expect, it } from "vitest";
import { EmbeddingsConfigError, getEmbeddingClient } from "./index";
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

describe("getEmbeddingClient — env wiring", () => {
  it("throws EmbeddingsConfigError on missing or unknown provider", () => {
    expect(() => getEmbeddingClient({})).toThrow(EmbeddingsConfigError);
    expect(() =>
      getEmbeddingClient({ EMBEDDINGS_PROVIDER: "openai", EMBEDDINGS_MODEL: "m" }),
    ).toThrow(EmbeddingsConfigError);
    expect(() => getEmbeddingClient({ EMBEDDINGS_PROVIDER: "fake" })).toThrow(
      EmbeddingsConfigError, // EMBEDDINGS_MODEL is required
    );
  });

  it("builds the fake client with dims frozen to EMBEDDING_DIMS", async () => {
    const client = getEmbeddingClient({
      EMBEDDINGS_PROVIDER: "fake",
      EMBEDDINGS_MODEL: "text-embedding-3-small",
    });
    expect(client.provider).toBe("fake");
    expect(client.model).toBe("text-embedding-3-small");
    expect(client.dims).toBe(EMBEDDING_DIMS);
    const [vec] = await client.embedBatch(["hello"]);
    expect(vec).toHaveLength(EMBEDDING_DIMS);
  });

  it("enforces the production belt for the fake provider", () => {
    const base = {
      EMBEDDINGS_PROVIDER: "fake",
      EMBEDDINGS_MODEL: "text-embedding-3-small",
      NODE_ENV: "production",
    };
    expect(() => getEmbeddingClient(base)).toThrow(EmbeddingsConfigError);
    expect(() => getEmbeddingClient({ ...base, ALLOW_FAKE_EMBEDDINGS: "1" })).not.toThrow();
  });

  it("requires LITELLM_BASE_URL and LITELLM_MASTER_KEY for litellm", () => {
    expect(() =>
      getEmbeddingClient({ EMBEDDINGS_PROVIDER: "litellm", EMBEDDINGS_MODEL: "m" }),
    ).toThrow(EmbeddingsConfigError);
    expect(() =>
      getEmbeddingClient({
        EMBEDDINGS_PROVIDER: "litellm",
        EMBEDDINGS_MODEL: "m",
        LITELLM_BASE_URL: "not a url",
        LITELLM_MASTER_KEY: "sk-x",
      }),
    ).toThrow(EmbeddingsConfigError);
  });

  it("builds a working litellm client from env (mock round trip)", async () => {
    mock = await startMockEmbeddingsServer((req) => okResponse(req.body.input));
    const client = getEmbeddingClient({
      EMBEDDINGS_PROVIDER: "litellm",
      EMBEDDINGS_MODEL: "text-embedding-3-small",
      LITELLM_BASE_URL: mock.baseUrl,
      LITELLM_MASTER_KEY: "sk-env-key",
    });
    expect(client.provider).toBe("litellm");
    expect(client.dims).toBe(EMBEDDING_DIMS);

    const vectors = await client.embedBatch(["t5", "t9"]);

    expect(mock.requests[0]?.authorization).toBe("Bearer sk-env-key");
    expect(mock.requests[0]?.body.model).toBe("text-embedding-3-small");
    expect(vectors.map((vec) => vec[0])).toEqual([5, 9]);
  });
});
