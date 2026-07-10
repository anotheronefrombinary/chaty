/**
 * @chaty/core — domain services. Pure TS, no HTTP (CLAUDE.md).
 * Tenant provisioning lives at the "@chaty/core/tenants" subpath export.
 */
export * from "./products/index";
export * from "./csv/index";
// Documents (week 2 — SPEC §7.1/§15.2). No "./documents" subpath exists in
// package.json exports (frozen), so the root barrel is the import path.
export * from "./documents/index";
// Business facts + compute_delivery (week 3 — SPEC §16.1) and the widget
// anon-token codec (§17.2). The package.json `exports` map is frozen, so these
// ride the root barrel until the integrator adds "./facts" / "./anon-token"
// subpaths.
export * from "./facts/index";
export * from "./anon-token/index";
// Owner-facing notification port (week 3 — SPEC §14.4/§5.5). Rides the root
// barrel like ./facts and ./anon-token (the package.json exports map is frozen).
export * from "./notify/index";
// Credits & billing (week 5 — SPEC §5): credit packs, the idempotent ledger
// grant, the §5.4 LiteLLM budget ratchet, usage analytics, and Stripe webhook
// idempotency/settlement. Rides the root barrel (exports map frozen). The
// Stripe SDK stays in apps/web; this layer is SDK-agnostic.
export * from "./billing/index";
