/**
 * @chaty/core — domain services. Pure TS, no HTTP (CLAUDE.md).
 * Tenant provisioning lives at the "@chaty/core/tenants" subpath export.
 */
export * from "./products/index";
export * from "./csv/index";
// Documents (week 2 — SPEC §7.1/§15.2). No "./documents" subpath exists in
// package.json exports (frozen), so the root barrel is the import path.
export * from "./documents/index";
