/**
 * @chaty/core — domain services. Pure TS, no HTTP (CLAUDE.md).
 * Tenant provisioning lives at the "@chaty/core/tenants" subpath export.
 */
export * from "./products/index";
export * from "./csv/index";
// Conversation-level helpers (SPEC §11.4/§14.7): the conversations.last_message_at
// denormalized activity cursor maintained by every message-save path so the inbox
// list + idle-analysis sweep stay index-driven. Rides the root barrel (exports
// map frozen — same pattern as ./facts, ./notify).
export * from "./conversations/index";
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
// Orders (phase 2 — SPEC §11.3): two-phase preview/create order flow, the
// admin order services, and the order-placed notification port. Rides the root
// barrel (exports map frozen — same pattern as ./facts, ./notify, ./billing).
export * from "./orders/index";
// AI conversation analysis (phase 2 — SPEC §11.4): analyzeConversation (idle
// summary/intent/sentiment/products, platform-side, 0 credits), the dashboard
// rollup, and the deterministic heuristic analyzer + reusable prompt/parse.
// Rides the root barrel (exports map frozen).
export * from "./analysis/index";
// Credential encryption (phase 3 — SPEC §14.6): AES-256-GCM
// encryptCredential/decryptCredential for the channel_connections /
// catalog_connections secret columns. Rides the root barrel (exports frozen).
export * from "./crypto/index";
// Customer channel integrations (phase 3 — SPEC §11.1): the inbound
// normalization contract, the ChannelAdapter registry, and dispatchInbound —
// the abstraction that routes a channel message into the SAME agent as the
// widget. Concrete adapters (Telegram/WhatsApp/Meta) are separate. Root barrel.
export * from "./channels/index";
// Catalog sync (phase 3 — SPEC §11.2): the CatalogAdapter registry, the
// mark-and-sweep syncCatalog dispatcher, and the shared normalization helpers.
// Concrete adapters (Woo/Shopify/CS-Cart) are separate. Root barrel.
export * from "./catalog/index";
// Subscription plans + entitlements (phase 4 — SPEC §11.5): PLANS config
// (like CREDIT_PACKS), the pure feature/limit helpers, and the server-side
// entitlement reads the enforcement middleware wraps. Rides the root barrel
// (exports map frozen — same pattern as ./billing).
export * from "./plans/index";
// Gateway-agnostic subscriptions (phase 4 — SPEC §11.5): the SubscriptionGateway
// interface (Paddle/LemonSqueezy/… plug in later — NOT Stripe), the ManualGateway
// + privileged setTenantPlan for pilots, and the monthly-allowance grant/sweep
// (rides the credit ledger). Root barrel.
export * from "./subscriptions/index";
// Data protection / PII (SPEC §14.6): per-end-user erasure (GDPR right-to-be-
// forgotten), per-end-user data-subject export, and the nightly retention sweep.
// Backs the admin end-users routes (apps/web) + the retention worker job. Rides
// the root barrel (exports map frozen — same pattern as ./subscriptions).
export * from "./pii/index";
// Catalog taxonomy (v1.3 §1): the category-tree service (advisory-lock
// integrity, slug suffixing, delete semantics) + the shared resolveCategoryFilter
// / expandCategoryDescendantsTx helpers Tasks 5/6 reuse. Rides the root barrel
// (exports map frozen — same pattern as ./orders, ./plans).
export * from "./taxonomy/index";
// Pricing & promotions engine (v1.3 §2): pure integer-cents effectiveUnitPrice /
// priceBounds, promotion zod configs + CRUD, the deterministic applyPromotions
// engine, and the active-promotion loader (tx-threaded + wrapper). Consumed by
// the products/orders services and the agent tools (Tasks 6/7/12). Rides the
// root barrel (exports map frozen — same pattern as ./taxonomy).
export * from "./pricing/index";
// Catalog translations (v1.3 §5): the Google v2 client, machine/manual
// translation service, daily-cap-guarded refresh, getLocalizedFields read side,
// and the best-effort enqueue. Consumed by the write paths, the catalog_translate
// worker job, and the agent tool locale substitution. Rides the root barrel
// (exports map frozen — same pattern as ./pricing).
export * from "./translations/index";
