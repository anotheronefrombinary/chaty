/**
 * Dead-letter failure-reason extraction (final-audit §14.5 / §15.4). When a job
 * exhausts its retries, pg-boss copies the original job's serialize-error output
 * (shape {name, message, stack}) into the dead_letter job's `output`; the console
 * surfaces WHY it failed from there. These tests pin that extraction — including
 * the re-enqueue case, where the marker is MERGED into the same output so the
 * failure reason survives.
 */
import { describe, expect, it } from "vitest";
import { failureReason } from "./dead-letters";

describe("failureReason", () => {
  it("reads a serialize-error output into {message, name}", () => {
    expect(failureReason({ name: "ModelTimeoutError", message: "LiteLLM timed out", stack: "…" })).toEqual({
      message: "LiteLLM timed out",
      name: "ModelTimeoutError",
    });
  });

  it("falls back to the name when there is no message", () => {
    expect(failureReason({ name: "Error" })).toEqual({ message: "Error", name: "Error" });
  });

  it("still finds the reason after a re-enqueue merged its marker into output", () => {
    // reenqueueDeadLetter does `output = output || jsonb_build_object(...)`, so the
    // original error keys and the marker keys coexist on the same object.
    const merged = {
      message: "connection refused",
      name: "DatabaseError",
      stack: "…",
      reenqueued_at: "2026-07-11T00:00:00Z",
      reenqueued_to: "ingest",
      new_job_id: "abc",
    };
    expect(failureReason(merged)).toEqual({ message: "connection refused", name: "DatabaseError" });
  });

  it("returns null for a marker-only / empty / non-object output", () => {
    expect(failureReason({ reenqueued_at: "x", reenqueued_to: "ingest" })).toBeNull();
    expect(failureReason(null)).toBeNull();
    expect(failureReason("nope")).toBeNull();
    expect(failureReason([])).toBeNull();
    expect(failureReason({ message: "   " })).toBeNull();
  });
});
