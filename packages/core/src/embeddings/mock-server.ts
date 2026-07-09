/**
 * TEST HELPER (not exported from the package): a minimal node:http stand-in
 * for the LiteLLM proxy's OpenAI-compatible POST /v1/embeddings, so the
 * litellm client's batching/retry/order behavior is exercised over a real
 * socket. Used by litellm.test.ts and index.test.ts only.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EMBEDDING_DIMS } from "@chaty/db";

export interface RecordedRequest {
  url: string | undefined;
  authorization: string | undefined;
  body: { model: string; input: string[] };
}

export type MockAction =
  | { status: number; json?: unknown; headers?: Record<string, string> }
  | "hang";

export type Responder = (req: RecordedRequest, requestIndex: number) => MockAction;

export interface MockEmbeddingsServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Dims-correct vector whose first component carries an id (order tracing). */
export function vecFor(id: number): number[] {
  const vec = new Array<number>(EMBEDDING_DIMS).fill(0);
  vec[0] = id;
  return vec;
}

/** First integer found in the text — the tests name inputs "t42", "v3 …". */
export function idOf(text: string): number {
  const match = /\d+/.exec(text);
  return match === null ? 0 : Number(match[0]);
}

/**
 * OpenAI-shaped success body. `data` is returned REVERSED on purpose: a
 * client that trusts array position instead of the `index` field fails the
 * order-preservation assertions.
 */
export function okResponse(input: string[]): MockAction {
  const data = input.map((text, index) => ({ index, embedding: vecFor(idOf(text)) }));
  data.reverse();
  return { status: 200, json: { object: "list", model: "test-model", data } };
}

export async function startMockEmbeddingsServer(
  responder: Responder,
): Promise<MockEmbeddingsServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const recorded: RecordedRequest = {
        url: req.url,
        authorization: req.headers.authorization,
        body: JSON.parse(raw) as RecordedRequest["body"],
      };
      requests.push(recorded);
      const action = responder(recorded, requests.length - 1);
      if (action === "hang") return; // never respond — exercises the client timeout
      res.writeHead(action.status, {
        "content-type": "application/json",
        ...(action.headers ?? {}),
      });
      res.end(JSON.stringify(action.json ?? { error: "mock error body" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
