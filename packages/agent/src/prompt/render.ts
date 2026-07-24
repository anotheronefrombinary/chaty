/**
 * renderSystemPrompt — assembles the layered system prompt in the FIXED §17.2
 * order for the prompt cache:
 *
 *   [ constitution (static, shared across ALL tenants) ]
 *   [ tenant block (per-tenant; changes only at settings save / catalog sync) ]
 *   → conversation is supplied by the run loop as `messages`, NOT here.
 *
 * The two sections are cacheable prefixes: the constitution is byte-identical
 * for every tenant, and the tenant block is byte-identical for a given tenant
 * until its settings or catalog change. This function therefore contains NO
 * per-request content — no timestamps, no rotating text, no conversation. Same
 * inputs ⇒ byte-identical output, so the caller can hand the two prefixes to
 * the provider as cache breakpoints (§17.2, §16.1 truth boundary: the tenant
 * block carries identity + rules only, never business facts).
 *
 * The return value exposes the sections and the character offsets where each
 * static section ends, so the run loop can set provider cache hints on exactly
 * those boundaries.
 */
import { PLATFORM_CONSTITUTION } from "./constitution";

/**
 * The minimal, structural view of a tenant this renderer needs. Accepts a full
 * tenants row, a TenantProfile, or any object with a name and settings — the
 * renderer only reads `name` and the two settings keys below, so it stays
 * decoupled from @chaty/db / @chaty/core row shapes and is trivially testable.
 */
export interface TenantPromptView {
  name: string;
  /** tenant.settings — `about` (business description) and `tone` are read; everything else is ignored. */
  settings?: Record<string, unknown> | null;
}

export interface RenderSystemPromptOptions {
  /**
   * TENANT_TOOL_DESC — this store's filterable attributes / options /
   * categories (computeToolDesc, §4). Recomputed at catalog sync, NOT per
   * request. Rendered into the tenant block so it shares the tenant cache
   * prefix. Omit when the catalog is empty/unknown.
   */
  toolDesc?: string;
  /**
   * Which business-fact keys this tenant has configured (working_hours,
   * address, phone, payment_methods, delivery_zones, custom:*). Drives the
   * availability note that tells the model these are fetchable via
   * get_business_facts (§16.1). Computed at settings save, NOT per request.
   * Sorted internally so ordering never busts the tenant cache prefix.
   */
  businessFactKeys?: readonly string[];
}

export interface RenderedSystemPrompt {
  /** The full system prompt: constitution section + tenant section, concatenated in §17.2 order. */
  system: string;
  /** The two cacheable sections, in order. `constitution` is globally shared; `tenant` is per-tenant. */
  sections: {
    /** Static, byte-identical for every tenant — the globally shared cache prefix. */
    constitution: string;
    /** Per-tenant; byte-identical until settings/sync change — the per-tenant cache prefix. */
    tenant: string;
  };
  /**
   * Character offsets into `system` where a prompt-cache breakpoint should be
   * placed — the END of each static section, in order: [end of constitution,
   * end of tenant block] (§17.2: "cache breakpoints after each static
   * section"). The last entry equals `system.length`.
   */
  cacheBreakpoints: number[];
}

/** Section separator — a blank line between the two blocks. Constant, so it never affects cache stability. */
const SECTION_SEPARATOR = "\n";

/** Read a string setting, trimmed; undefined when absent, non-string, or empty. */
function readStringSetting(
  settings: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  if (!settings) return undefined;
  const raw = settings[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Build the per-tenant block (§17.2 second section). Pure data — name, about,
 * tone, TENANT_TOOL_DESC, and the business-facts availability note. No
 * per-request content: given the same tenant view + options it is
 * byte-identical, which is what makes it a stable cache prefix.
 */
function renderTenantBlock(
  tenant: TenantPromptView,
  options: RenderSystemPromptOptions,
): string {
  const name = tenant.name.trim() || "this business";
  const about = readStringSetting(tenant.settings, "about");
  const tone = readStringSetting(tenant.settings, "tone") ?? "friendly and concise";

  const lines: string[] = [
    `# About this business`,
    ``,
    `You are the customer assistant for ${name}.`,
  ];

  if (about !== undefined) {
    lines.push(``, `About the business:`, about);
  }

  lines.push(``, `Tone: ${tone}.`);

  if (options.toolDesc !== undefined && options.toolDesc.trim() !== "") {
    lines.push(
      ``,
      `When searching this store's catalog with search_products, these are the`,
      `filters that exist for this store — use them to ask the right narrowing`,
      `questions:`,
      options.toolDesc.trim(),
    );
  }

  // Business-facts availability note (§16.1). Sorted for cache stability so the
  // caller's key ordering can never bust the tenant prefix.
  const factKeys = [...(options.businessFactKeys ?? [])]
    .map((k) => k.trim())
    .filter((k) => k !== "")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (factKeys.length > 0) {
    lines.push(
      ``,
      `Structured business facts are available via the get_business_facts tool:`,
      factKeys.join(", ") + ".",
      `Use it (not memory or prose search) for these, and compute_delivery for`,
      `delivery fees. If a fact you need is not configured, say you are not sure`,
      `and offer a human.`,
    );
  } else {
    lines.push(
      ``,
      `Use the get_business_facts tool for hours, address, phone, payment`,
      `methods, and delivery zones, and compute_delivery for delivery fees. If a`,
      `fact is not configured, say you are not sure and offer a human.`,
    );
  }

  // Order-flow nudge (§4 ordering path). Lives in the TENANT block, not the
  // constitution, so editing it never busts the global cache prefix. Pure text —
  // no per-request content — so the tenant prefix stays byte-stable.
  lines.push(
    ``,
    `When the customer wants to buy: confirm the product and any options plus ` +
      `quantity, then call preview_order to get a server-priced summary, read that ` +
      `summary back, and only after an explicit yes call create_order. Never quote a ` +
      `total you did not get from preview_order.`,
  );

  // Trailing newline so the block ends cleanly at its cache breakpoint.
  return lines.join("\n") + "\n";
}

/**
 * Render the layered system prompt for a tenant. See the module doc for the
 * cache layout. The conversation is NOT included — the run loop passes history
 * as `messages` to streamText (§4).
 */
export function renderSystemPrompt(
  tenant: TenantPromptView,
  options: RenderSystemPromptOptions = {},
): RenderedSystemPrompt {
  const constitution = PLATFORM_CONSTITUTION;
  const tenantBlock = renderTenantBlock(tenant, options);
  const system = constitution + SECTION_SEPARATOR + tenantBlock;

  // Breakpoint 1: end of the constitution PLUS the separator that follows it —
  // so the shared prefix the run loop caches is exactly the constitution
  // region up to where tenant-specific bytes begin. Breakpoint 2: end of the
  // whole system string.
  const afterConstitution = constitution.length + SECTION_SEPARATOR.length;
  const cacheBreakpoints = [afterConstitution, system.length];

  return {
    system,
    sections: { constitution, tenant: tenantBlock },
    cacheBreakpoints,
  };
}
