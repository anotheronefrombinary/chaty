/**
 * TEST HELPER (not exported from the package): a minimal node:http stand-in for
 * the LiteLLM proxy admin API's POST /key/generate, so provisionTenantKey's
 * auth header / body / response handling is exercised over a real socket.
 * Used by provisioning.test.ts only.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedAdminRequest {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
}

export type AdminAction =
  | { status: number; json?: unknown }
  | { status: number; raw: string };

export type AdminResponder = (req: RecordedAdminRequest, index: number) => AdminAction;

export interface MockAdminServer {
  baseUrl: string;
  requests: RecordedAdminRequest[];
  close(): Promise<void>;
}

/** Default success: echo a freshly "generated" virtual key. */
export function okKey(key = "sk-tenant-generated"): AdminAction {
  return { status: 200, json: { key, key_name: `sk-...${key.slice(-4)}`, models: [] } };
}

export async function startMockAdminServer(
  responder: AdminResponder = () => okKey(),
): Promise<MockAdminServer> {
  const requests: RecordedAdminRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      let body: unknown;
      try {
        body = raw === "" ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const recorded: RecordedAdminRequest = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body,
      };
      requests.push(recorded);
      const action = responder(recorded, requests.length - 1);
      res.writeHead(action.status, { "content-type": "application/json" });
      if ("raw" in action) res.end(action.raw);
      else res.end(JSON.stringify(action.json ?? {}));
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
