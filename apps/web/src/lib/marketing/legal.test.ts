import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  getLegalDocument,
  getLegalDocuments,
  isLegalPublished,
  legalDocsDir,
  LEGAL_DOCUMENTS,
  LEGAL_PUBLISH_STATE,
  LEGAL_SLUGS,
} from "./legal";
import { inlineText, type MdNode } from "./md";
import { MARKETING_ROUTES } from "./routes";

/**
 * The legal set resolves and renders. This is the test that turns "somebody
 * moved docs/legal" from a production 500 into a red CI run — the pages read
 * files from outside the app directory, which no typecheck can verify.
 */

function textOf(nodes: readonly MdNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "heading":
        case "paragraph":
          return inlineText(node.children);
        case "blockquote":
          return textOf(node.children);
        case "list":
          return node.items.map((item) => inlineText(item.children)).join(" ");
        case "table":
          return [...node.head, ...node.rows.flat()].map(inlineText).join(" ");
        case "code":
          return node.value;
        case "hr":
          return "";
      }
    })
    .join("\n");
}

describe("legal document sources", () => {
  it("points at a directory that exists", () => {
    expect(fs.existsSync(legalDocsDir())).toBe(true);
  });

  it("honours MARKETING_DOCS_DIR", () => {
    expect(legalDocsDir({ MARKETING_DOCS_DIR: "/srv/docs" })).toBe(
      path.join("/srv/docs", "legal"),
    );
  });

  it("lists exactly the slugs it declares, with distinct files and paths", () => {
    expect(LEGAL_DOCUMENTS.map((d) => d.slug)).toEqual([...LEGAL_SLUGS]);
    expect(new Set(LEGAL_DOCUMENTS.map((d) => d.file)).size).toBe(LEGAL_DOCUMENTS.length);
    expect(new Set(LEGAL_DOCUMENTS.map((d) => d.href)).size).toBe(LEGAL_DOCUMENTS.length);
    for (const doc of LEGAL_DOCUMENTS) {
      expect(fs.existsSync(path.join(legalDocsDir(), doc.file)), doc.file).toBe(true);
    }
  });

  it("has a marketing route for every document", () => {
    for (const doc of LEGAL_DOCUMENTS) {
      const route = MARKETING_ROUTES.find((r) => r.key === doc.routeKey);
      expect(route, doc.slug).toBeDefined();
      expect(route!.path).toBe(doc.href);
    }
  });
});

describe("every legal slug resolves and renders", () => {
  it.each(LEGAL_SLUGS.map((slug) => [slug] as const))("%s", (slug) => {
    const doc = getLegalDocument(slug);

    expect(doc.title.trim()).not.toBe("");
    expect(doc.nodes.length).toBeGreaterThan(20);
    expect(doc.outline.length).toBeGreaterThan(3);
    expect(doc.version).toMatch(/^\d+\.\d+\.\d+/);

    const text = textOf(doc.nodes);
    expect(text.length).toBeGreaterThan(2000);
    // No node renders to nothing — an empty <p> or <li> means a parse dropped
    // content on the floor.
    for (const node of doc.nodes) {
      if (node.kind === "paragraph") expect(inlineText(node.children).trim()).not.toBe("");
      if (node.kind === "list")
        for (const item of node.items) expect(inlineText(item.children).trim()).not.toBe("");
    }
  });

  it("caches: the same object comes back on a second read", () => {
    expect(getLegalDocument("dpa")).toBe(getLegalDocument("dpa"));
  });

  it("rewrites cross-document links to public paths, never to .md files", () => {
    const links = JSON.stringify(getLegalDocuments());
    expect(links).toContain('"href":"/legal/privacy"');
    expect(links).not.toMatch(/"href":"[^"]*\.md"/);
  });

  it("gives every outline entry a usable anchor id", () => {
    for (const doc of getLegalDocuments()) {
      for (const entry of doc.outline) {
        expect(entry.id, `${doc.slug}: ${entry.text}`).toMatch(/^[a-z0-9-]+$/);
      }
    }
  });
});

describe("publish state", () => {
  it("stays draft until counsel clears the set (docs/legal/README.md)", () => {
    // Deliberately asserted: flipping this constant must be a conscious edit
    // that also turns indexing and the sitemap entries on.
    expect(LEGAL_PUBLISH_STATE).toBe("draft");
    expect(isLegalPublished()).toBe(false);
  });

  it("still has unresolved placeholders while it is a draft", () => {
    const placeholders = getLegalDocuments().flatMap((doc) =>
      JSON.stringify(doc.nodes).match(/"kind":"placeholder"/g) ?? [],
    );
    // If this ever hits zero, the documents were completed — publishing is then
    // a legal decision, not an automatic one, hence the explicit test above.
    expect(placeholders.length).toBeGreaterThan(0);
  });
});
