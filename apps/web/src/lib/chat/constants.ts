/**
 * Shared copy + tunables for the public widget endpoints (SPEC §4, §5, §14.1).
 *
 * The offline fallback is deliberately NOT an error: at zero balance or with the
 * agent paused, the customer sees a warm "leave your details" message, never a
 * red failure (§5.5 / §17.3). A model/config error is different — that is the
 * generic "try again" below, which a tenant WITH credits may see; it must never
 * be confused with the zero-balance offline fallback (§5.4).
 */

/** Zero-balance / agent-paused fallback (§5.5, §17.3). Widget shows a contact form. */
export const OFFLINE_FALLBACK =
  "Our assistant is offline right now. Leave your email or phone and the team will get back to you shortly.";

/** Model/config failure (§5.4): a tenant WITH credits — generic, transient, refunded. */
export const GENERIC_UNAVAILABLE =
  "Sorry — I hit a snag on my end. Please try again in a moment.";

/** §14.1 rate-limit defaults (windows in ms). IP/tenant caps are settings-overridable. */
export const LIMITS = {
  chatAnonPerHour: 20,
  chatIpPerHour: 60,
  chatTenantPerDay: 2000,
  mintIpPerHour: 30,
  contactAnonPerHour: 10,
  /** §14.3 image uploads: per-visitor and per-IP hourly caps (uploads spend no credit). */
  uploadAnonPerHour: 20,
  uploadIpPerHour: 40,
  /**
   * §10 wk6 public-signup anti-abuse: tenant provisioning per source IP per
   * hour. A legit user signs up once; this bounds a script that creates many
   * tenants (each = a LiteLLM key + credit-free playground access). Generous
   * enough for a shared NAT, tight enough to cap the abuse cost vector.
   */
  signupIpPerHour: 10,
} as const;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** Response header the routes stamp so callers (and tests) can read the outcome. */
export const OUTCOME_HEADER = "X-Chaty-Outcome";
export type ChatOutcome =
  | "served"
  | "fallback"
  | "queued"
  | "error"
  | "challenge"
  | "rate_limited";
