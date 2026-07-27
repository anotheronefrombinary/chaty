/**
 * Client contract test for channels-api.ts's connectMeta (SP1 Embedded Signup
 * completion call). No live network — mocks global fetch and asserts the
 * request shape (URL, method, body) the server route
 * (/api/admin/channels/meta/connect) expects. The FB.login popup itself is
 * validated manually in dev mode — not unit-testable in a node test env with
 * no window/FB SDK (SP1 design §9).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMeta } from "./channels-api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connectMeta", () => {
  it("POSTs {platformGroup, code} to /api/admin/channels/meta/connect for the Messenger/IG flow", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await connectMeta({ platformGroup: "meta", code: "AQD_shortlived_code" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/admin/channels/meta/connect");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      platformGroup: "meta",
      code: "AQD_shortlived_code",
    });
  });

  it("carries wabaId + phoneNumberId for the WhatsApp Embedded Signup flow", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await connectMeta({
      platformGroup: "whatsapp",
      code: "AQD_wa_code",
      wabaId: "999888777",
      phoneNumberId: "10987654321",
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      platformGroup: "whatsapp",
      code: "AQD_wa_code",
      wabaId: "999888777",
      phoneNumberId: "10987654321",
    });
  });

  it("surfaces a non-2xx response as an ApiError, same contract as the other channel calls", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: "invalid_input", message: "Validation failed." }, 400));
    vi.stubGlobal("fetch", fetchMock);

    await expect(connectMeta({ platformGroup: "meta", code: "bad" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_input",
    });
  });
});
