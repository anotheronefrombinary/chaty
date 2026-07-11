/**
 * Unit coverage for the dynamic-port helper (CI robustness): startWebServer no
 * longer hardcodes :3100 — it derives a free port per boot via findFreePort()
 * so two server-booting http suites can run concurrently (e.g. under
 * `pnpm -r test`) without a port clash. This test asserts the helper's contract:
 * every call yields a DISTINCT, valid, currently-bindable port. It boots no web
 * server, so it is fast and DB-free.
 */
import net from "node:net";
import { describe, expect, it } from "vitest";
import { findFreePort } from "./http-helpers.js";

/** Confirm a port is actually free right now by binding + releasing it. */
async function isBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

describe("findFreePort", () => {
  it("returns distinct ports across calls", async () => {
    const ports: number[] = [];
    for (let i = 0; i < 8; i += 1) ports.push(await findFreePort());
    expect(new Set(ports).size).toBe(ports.length);
  });

  it("returns distinct ports even under concurrent calls", async () => {
    const ports = await Promise.all(
      Array.from({ length: 8 }, () => findFreePort()),
    );
    expect(new Set(ports).size).toBe(ports.length);
  });

  it("returns valid, currently-bindable TCP ports", async () => {
    const port = await findFreePort();
    expect(port).toBeGreaterThan(1024);
    expect(port).toBeLessThan(65_536);
    expect(await isBindable(port)).toBe(true);
  });
});
