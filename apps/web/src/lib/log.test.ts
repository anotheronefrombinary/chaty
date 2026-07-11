/**
 * Shared structured-logger tests (final-audit §14.5). Asserts the one-JSON-line
 * contract, the level→stream routing, the Error/circular-safe serialization, and
 * errorFields — the properties a log aggregator depends on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, errorFields, log, LOG_SOURCE } from "./log";

/** Parse the single JSON line a spied console call emitted. */
function line(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  expect(spy).toHaveBeenCalledTimes(1);
  return JSON.parse(spy.mock.calls[0]![0] as string) as Record<string, unknown>;
}

describe("structured logger", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits ONE JSON object per line: ts + level + source + event + fields", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    createLogger("chaty.test").error("boom", { tenantId: "t1", count: 3 });
    const l = line(spy);
    expect(l).toMatchObject({
      level: "error",
      source: "chaty.test",
      event: "boom",
      tenantId: "t1",
      count: 3,
    });
    expect(typeof l.ts).toBe("string");
    expect(Number.isNaN(new Date(l.ts as string).getTime())).toBe(false);
  });

  it("routes warn/error → stderr and info/debug → stdout", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const l = createLogger("s");
    l.error("e");
    l.warn("w");
    l.info("i");
    l.debug("d");
    expect(err).toHaveBeenCalledTimes(2);
    expect(out).toHaveBeenCalledTimes(2);
  });

  it("errorFields reduces an Error to {error, errorName} and drops the stack", () => {
    expect(errorFields(new TypeError("bad thing"))).toEqual({
      error: "bad thing",
      errorName: "TypeError",
    });
    expect(errorFields("plain string")).toEqual({ error: "plain string" });
  });

  it("serializes an Error field to {name,message} and survives a circular ref", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    createLogger("s").error("evt", { err: new RangeError("x"), circular });
    const l = line(spy);
    expect(l.err).toEqual({ name: "RangeError", message: "x" });
    expect((l.circular as { self: unknown }).self).toBe("[circular]");
  });

  it("the default logger is source chaty.web", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    log.error("evt");
    expect(line(spy).source).toBe(LOG_SOURCE.web);
  });
});
