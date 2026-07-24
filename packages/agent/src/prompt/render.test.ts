/**
 * renderSystemPrompt — §17.2 cache layout: fixed section order, byte-stable
 * constitution + tenant sections, cache breakpoints, and NO conversation/
 * timestamp content.
 */
import { describe, expect, it } from "vitest";
import { PLATFORM_CONSTITUTION } from "./constitution";
import { renderSystemPrompt, type TenantPromptView } from "./render";

const acme: TenantPromptView = {
  name: "Acme Shoes",
  settings: {
    about: "We sell hand-made leather shoes in Tbilisi.",
    tone: "friendly",
    // noise the renderer must ignore:
    welcome_message: "Welcome!",
    default_currency: "USD",
  },
};

const toolDesc =
  "Filterable attributes: gender, material · Options: Color, Size · Categories: loafers, running";

describe("renderSystemPrompt — section order (§17.2)", () => {
  it("emits constitution first, then the tenant block, and no conversation", () => {
    const { system, sections } = renderSystemPrompt(acme, {
      toolDesc,
      businessFactKeys: ["working_hours", "address"],
    });

    // constitution is the very first section
    expect(system.startsWith(PLATFORM_CONSTITUTION)).toBe(true);
    expect(sections.constitution).toBe(PLATFORM_CONSTITUTION);

    // tenant block follows and carries the tenant data
    expect(system).toContain("Acme Shoes");
    expect(system.indexOf(PLATFORM_CONSTITUTION)).toBeLessThan(
      system.indexOf("Acme Shoes"),
    );

    // system is exactly constitution-section ++ tenant-section
    expect(system).toBe(sections.constitution + "\n" + sections.tenant);
  });

  it("renders the tenant block as pure data: name, about, tone, tool desc, facts note", () => {
    const { sections } = renderSystemPrompt(acme, {
      toolDesc,
      businessFactKeys: ["working_hours", "address", "delivery_zones"],
    });
    const block = sections.tenant;
    expect(block).toContain("Acme Shoes");
    expect(block).toContain("We sell hand-made leather shoes in Tbilisi.");
    expect(block).toContain("Tone: friendly.");
    expect(block).toContain(toolDesc);
    expect(block).toContain("get_business_facts");
    // fact keys are sorted (cache stability) regardless of input order
    expect(block).toContain("address, delivery_zones, working_hours.");
  });

  it("falls back to the default tone and omits the about line when settings are sparse", () => {
    const { sections } = renderSystemPrompt({ name: "Bare Shop" });
    expect(sections.tenant).toContain("Bare Shop");
    expect(sections.tenant).toContain("Tone: friendly and concise.");
    expect(sections.tenant).not.toContain("About the business:");
  });
});

describe("renderSystemPrompt — cache stability (§17.2)", () => {
  it("is byte-identical across renders with the same inputs (no timestamps/rotating content)", () => {
    const a = renderSystemPrompt(acme, { toolDesc, businessFactKeys: ["phone"] });
    const b = renderSystemPrompt(acme, { toolDesc, businessFactKeys: ["phone"] });
    expect(b.system).toBe(a.system);
    expect(b.sections.tenant).toBe(a.sections.tenant);
    expect(b.cacheBreakpoints).toEqual(a.cacheBreakpoints);
  });

  it("keeps the constitution section byte-identical across DIFFERENT tenants (shared prefix)", () => {
    const a = renderSystemPrompt(acme, { toolDesc });
    const b = renderSystemPrompt(
      { name: "Beta Books", settings: { about: "Books.", tone: "professional" } },
      { toolDesc: "Filterable attributes: none · Options: none · Categories: cookbooks" },
    );
    expect(a.sections.constitution).toBe(b.sections.constitution);
    expect(a.sections.constitution).toBe(PLATFORM_CONSTITUTION);
    // ...but the tenant sections differ
    expect(a.sections.tenant).not.toBe(b.sections.tenant);
  });

  it("sorts business-fact keys so caller ordering never busts the tenant prefix", () => {
    const a = renderSystemPrompt(acme, {
      businessFactKeys: ["working_hours", "address", "phone"],
    });
    const b = renderSystemPrompt(acme, {
      businessFactKeys: ["phone", "working_hours", "address"],
    });
    expect(a.sections.tenant).toBe(b.sections.tenant);
  });
});

describe("renderSystemPrompt — cache breakpoints", () => {
  it("marks the end of each static section, last equal to system length", () => {
    const { system, sections, cacheBreakpoints } = renderSystemPrompt(acme, {
      toolDesc,
      businessFactKeys: ["phone"],
    });
    expect(cacheBreakpoints).toHaveLength(2);
    // breakpoint 1: exactly where tenant-specific bytes begin
    expect(system.slice(0, cacheBreakpoints[0])).toBe(sections.constitution + "\n");
    expect(system.slice(cacheBreakpoints[0]!)).toBe(sections.tenant);
    // breakpoint 2: end of the whole prompt
    expect(cacheBreakpoints[1]).toBe(system.length);
  });
});

describe("renderSystemPrompt — order-flow nudge (tenant block, cache-stable)", () => {
  const NUDGE =
    "When the customer wants to buy: confirm the product and any options plus " +
    "quantity, then call preview_order to get a server-priced summary, read that " +
    "summary back, and only after an explicit yes call create_order. Never quote a " +
    "total you did not get from preview_order.";

  it("puts the preview_order → create_order nudge in the tenant section", () => {
    const { sections } = renderSystemPrompt({ name: "S" }, {});
    expect(sections.tenant).toContain("preview_order");
    expect(sections.tenant).toContain("create_order");
    expect(sections.tenant).toContain(NUDGE);
  });

  it("does NOT put the nudge in the constitution (global cache prefix untouched)", () => {
    const { sections } = renderSystemPrompt({ name: "S" }, {});
    expect(sections.constitution).toBe(PLATFORM_CONSTITUTION);
    expect(sections.constitution).not.toContain(NUDGE);
    expect(sections.constitution).not.toContain("preview_order");
  });

  it("stays byte-identical across renders with the same inputs", () => {
    const a = renderSystemPrompt({ name: "S" }, {});
    const b = renderSystemPrompt({ name: "S" }, {});
    expect(b.sections.tenant).toBe(a.sections.tenant);
  });
});
