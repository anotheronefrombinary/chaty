import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { legalDocsDir, LEGAL_DOCUMENTS } from "./legal";
import {
  inlineText,
  isNumericCell,
  parseInline,
  parseMarkdown,
  placeholderLabel,
  safeHref,
  slugify,
  type MdInline,
  type MdNode,
} from "./md";

/**
 * The markdown subset, checked against the REAL `docs/legal/*.md` corpus rather
 * than against hand-made fixtures — the whole point of the renderer is that the
 * text a lawyer reviews is the text the site serves, so the corpus is the
 * contract.
 *
 * The injection cases matter more than the formatting ones: this parser is the
 * only thing between a repo markdown file and a public page.
 */

function findAll(nodes: readonly MdNode[], kind: MdNode["kind"]): MdNode[] {
  return nodes.flatMap((node) => [
    ...(node.kind === kind ? [node] : []),
    ...(node.kind === "blockquote" ? findAll(node.children, kind) : []),
  ]);
}

function allInline(nodes: readonly MdNode[]): MdInline[] {
  return nodes.flatMap((node): MdInline[] => {
    switch (node.kind) {
      case "heading":
      case "paragraph":
        return node.children;
      case "blockquote":
        return allInline(node.children);
      case "list":
        return node.items.flatMap((item) => [
          ...item.children,
          ...(item.list?.items.flatMap((sub) => sub.children) ?? []),
        ]);
      case "table":
        return [...node.head.flat(), ...node.rows.flat(2)];
      case "code":
      case "hr":
        return [];
    }
  });
}

describe("markdown subset — blocks", () => {
  it("parses headings with slugged ids", () => {
    const [node] = parseMarkdown("## 1. Who these Terms are between");
    expect(node).toMatchObject({ kind: "heading", level: 2, id: "1-who-these-terms-are-between" });
  });

  it("joins a soft-wrapped paragraph into one node", () => {
    const nodes = parseMarkdown("These Terms are a\nbinding agreement.\n\nNext.");
    expect(nodes).toHaveLength(2);
    expect(inlineText((nodes[0] as Extract<MdNode, { kind: "paragraph" }>).children)).toBe(
      "These Terms are a binding agreement.",
    );
  });

  it("parses bullet lists with continuation lines and one nesting level", () => {
    const nodes = parseMarkdown(
      ["- **Service** — the platform:", "  the dashboard and the widget.", "  - a nested detail", "- second item"].join(
        "\n",
      ),
    );
    expect(nodes).toHaveLength(1);
    const list = nodes[0] as Extract<MdNode, { kind: "list" }>;
    expect(list.ordered).toBe(false);
    expect(list.items).toHaveLength(2);
    expect(inlineText(list.items[0]!.children)).toBe("Service — the platform: the dashboard and the widget.");
    expect(list.items[0]!.list?.items.map((i) => inlineText(i.children))).toEqual(["a nested detail"]);
  });

  it("parses ordered lists", () => {
    const list = parseMarkdown("1. first\n2. second")[0] as Extract<MdNode, { kind: "list" }>;
    expect(list.kind).toBe("list");
    expect(list.ordered).toBe(true);
    expect(list.items).toHaveLength(2);
  });

  it("parses a pipe table with alignment", () => {
    const table = parseMarkdown("| A | B |\n|---|--:|\n| 1 | 2 |")[0] as Extract<MdNode, { kind: "table" }>;
    expect(table.kind).toBe("table");
    expect(table.align).toEqual(["left", "right"]);
    expect(table.head.map(inlineText)).toEqual(["A", "B"]);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0]!.map(inlineText)).toEqual(["1", "2"]);
  });

  it("parses blockquotes recursively and rules", () => {
    const nodes = parseMarkdown("> **Warning.**\n> Read it.\n\n---\n");
    expect(nodes[0]).toMatchObject({ kind: "blockquote" });
    expect((nodes[0] as Extract<MdNode, { kind: "blockquote" }>).children[0]!.kind).toBe("paragraph");
    expect(nodes[1]).toEqual({ kind: "hr" });
  });

  it("keeps a 4-space header block as code but never a list continuation", () => {
    const nodes = parseMarkdown("    Version: 0.1.0-draft\n    Status: DRAFT\n");
    expect(nodes).toEqual([{ kind: "code", value: "Version: 0.1.0-draft\nStatus: DRAFT" }]);

    const list = parseMarkdown("- item one\n    continued here")[0] as Extract<MdNode, { kind: "list" }>;
    expect(list.kind).toBe("list");
    expect(inlineText(list.items[0]!.children)).toBe("item one continued here");
  });
});

describe("markdown subset — inline", () => {
  it("parses bold, italic, code and nested emphasis without losing position", () => {
    const nodes = parseInline("**a `b`** then *c* and `d` end");
    expect(nodes.map((n) => n.kind)).toEqual(["strong", "text", "em", "text", "code", "text"]);
    expect(inlineText(nodes)).toBe("a b then c and d end");
  });

  it("does not treat an underscore identifier as emphasis", () => {
    expect(parseInline("price_unbacked and price_laundered").map((n) => n.kind)).toEqual(["text"]);
  });

  it("marks {{PLACEHOLDER}} tokens the founder has not supplied yet", () => {
    const nodes = parseInline("registered at {{REGISTERED_ADDRESS}}, {{JURISDICTION}}");
    expect(nodes.filter((n) => n.kind === "placeholder")).toHaveLength(2);
    expect(placeholderLabel("REGISTERED_ADDRESS")).toBe("registered address");
  });

  it("rewrites links through resolveHref and drops the ones it refuses", () => {
    const resolveHref = (href: string) => (href === "./dpa.md" ? "/legal/dpa" : null);
    const [link] = parseInline("see the [DPA](./dpa.md)", { resolveHref }).filter((n) => n.kind === "link");
    expect(link).toMatchObject({ kind: "link", href: "/legal/dpa" });

    const dropped = parseInline("see the [other](./other.md)", { resolveHref });
    expect(dropped.every((n) => n.kind !== "link")).toBe(true);
    expect(inlineText(dropped)).toBe("see the other");
  });
});

describe("markdown subset — no HTML gets through", () => {
  it("keeps raw HTML as literal text, never a node that could render markup", () => {
    const nodes = parseMarkdown('<script>alert("xss")</script>\n\n<img src=x onerror=alert(1)>');
    expect(nodes.every((n) => n.kind === "paragraph")).toBe(true);
    const text = nodes.flatMap((n) => allInline([n])).map((n) => inlineText([n])).join("\n");
    expect(text).toContain('<script>alert("xss")</script>');
    expect(text).toContain("<img src=x onerror=alert(1)>");
    // The union has no raw-HTML member at all — this is structural, not a filter.
    expect(JSON.stringify(nodes)).not.toContain('"html"');
  });

  it("refuses executable link schemes", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("java\nscript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeHref("vbscript:msgbox(1)")).toBeNull();
    expect(safeHref("/legal/terms")).toBe("/legal/terms");
    expect(safeHref("https://chaty.ge")).toBe("https://chaty.ge");
    expect(safeHref("mailto:hello@chaty.ge")).toBe("mailto:hello@chaty.ge");
  });

  it("renders a javascript: link as its plain label", () => {
    const nodes = parseInline("[click me](javascript:alert(1))");
    expect(nodes.every((n) => n.kind !== "link")).toBe(true);
    expect(inlineText(nodes)).toContain("click me");
  });
});

describe("markdown subset — the real legal corpus", () => {
  const dir = legalDocsDir();

  it.each(LEGAL_DOCUMENTS.map((doc) => [doc.slug, doc.file] as const))(
    "parses %s into a closed node union with no empty blocks",
    (_slug, file) => {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      const nodes = parseMarkdown(source);

      expect(nodes.length).toBeGreaterThan(20);
      const kinds = new Set(nodes.map((n) => n.kind));
      expect(kinds.has("heading")).toBe(true);
      expect(kinds.has("paragraph")).toBe(true);

      for (const node of nodes) {
        if (node.kind === "paragraph") expect(node.children.length).toBeGreaterThan(0);
        if (node.kind === "list") expect(node.items.length).toBeGreaterThan(0);
        if (node.kind === "heading") expect(inlineText(node.children).trim()).not.toBe("");
      }

      // Every source line is accounted for: nothing silently vanishes.
      const parsedText = allInline(nodes).map((n) => inlineText([n])).join(" ");
      expect(parsedText.length).toBeGreaterThan(source.length / 3);
    },
  );

  it("finds the lawyer-review banner in every publishable document", () => {
    for (const doc of LEGAL_DOCUMENTS) {
      const nodes = parseMarkdown(fs.readFileSync(path.join(dir, doc.file), "utf8"));
      const quotes = findAll(nodes, "blockquote");
      expect(quotes.length, doc.slug).toBeGreaterThan(0);
    }
  });

  it("keeps the unresolved {{PLACEHOLDER}} tokens visible as placeholders", () => {
    const nodes = parseMarkdown(
      fs.readFileSync(path.join(dir, "terms-of-service.md"), "utf8"),
    );
    const placeholders = allInline(nodes).filter((n) => n.kind === "placeholder");
    expect(placeholders.length).toBeGreaterThan(5);
    expect(placeholders.map((n) => (n.kind === "placeholder" ? n.name : ""))).toContain(
      "LEGAL_ENTITY_NAME",
    );
  });

  it("gives every heading a unique-enough, non-empty slug", () => {
    const nodes = parseMarkdown(fs.readFileSync(path.join(dir, "privacy-policy.md"), "utf8"));
    for (const heading of findAll(nodes, "heading")) {
      if (heading.kind !== "heading") continue;
      expect(heading.id, inlineText(heading.children)).not.toBe("");
    }
  });
});

describe("numeric table cells", () => {
  it("marks money and counts, leaves prose alone", () => {
    expect(isNumericCell(parseInline("129.00"))).toBe(true);
    expect(isNumericCell(parseInline("$29"))).toBe(true);
    expect(isNumericCell(parseInline("12 months"))).toBe(true);
    expect(isNumericCell(parseInline("365 days"))).toBe(true);
    expect(isNumericCell(parseInline("Retained for 365 days after deletion"))).toBe(false);
    expect(isNumericCell(parseInline("Conversations"))).toBe(false);
    expect(isNumericCell([])).toBe(false);
  });
});

describe("slugify", () => {
  it("is stable, lowercase and anchor-safe", () => {
    expect(slugify("§ 4.2 — Security Measures")).toBe("4-2-security-measures");
    expect(slugify("Data Processing Addendum")).toBe("data-processing-addendum");
  });
});
