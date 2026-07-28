/**
 * A markdown SUBSET renderer — parser only, no HTML.
 *
 * Why this exists: the legal set (`docs/legal/*.md`) is the text a lawyer
 * reviews, so the repo markdown must stay the single source and the site must
 * render it. No markdown library is installed and none may be added
 * (CLAUDE.md), so this parses the exact subset those documents use and returns
 * a CLOSED node union that React renders element by element.
 *
 * SECURITY — there is no raw-HTML passthrough, by construction. `<script>` in
 * the source becomes a `text` node whose value is the literal characters; React
 * escapes it on render, and nothing in this module ever produces a string that
 * a caller could hand to `dangerouslySetInnerHTML`. Link targets are
 * allow-listed (`/`, `#`, `http(s):`, `mailto:`), so `javascript:` and `data:`
 * URLs degrade to plain text.
 *
 * Supported: `#`–`####` headings · paragraphs · `**bold**` · `*italic*` ·
 * `` `code` `` · `[links](href)` · `{{PLACEHOLDER}}` tokens · bullet and
 * ordered lists (one level of nesting) · pipe tables with alignment ·
 * blockquotes · fenced and 4-space-indented code blocks · `---` rules.
 *
 * Deliberately NOT supported (unused by the corpus, and each one is a way to
 * get this wrong): `_emphasis_` (would fire inside `price_unbacked` and
 * `{{PLACEHOLDERS}}`), images, footnotes, autolinks, HTML blocks.
 */

export type MdInline =
  | { kind: "text"; value: string }
  | { kind: "strong"; children: MdInline[] }
  | { kind: "em"; children: MdInline[] }
  | { kind: "code"; value: string }
  | { kind: "link"; href: string; children: MdInline[] }
  /** `{{LEGAL_ENTITY_NAME}}` — a detail the founder/counsel has not supplied. */
  | { kind: "placeholder"; name: string };

export type MdAlign = "left" | "center" | "right";

export interface MdListItem {
  children: MdInline[];
  /** One level of nesting is enough for the corpus; deeper nesting flattens. */
  list?: { ordered: boolean; items: MdListItem[] };
}

export type MdNode =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; id: string; children: MdInline[] }
  | { kind: "paragraph"; children: MdInline[] }
  | { kind: "list"; ordered: boolean; items: MdListItem[] }
  | { kind: "blockquote"; children: MdNode[] }
  /** `head` is a row of cells; `rows` is a list of rows of cells. */
  | { kind: "table"; align: MdAlign[]; head: MdInline[][]; rows: MdInline[][][] }
  | { kind: "code"; value: string }
  | { kind: "hr" };

export interface MdOptions {
  /**
   * Rewrite a link target before it is allow-listed — this is how
   * `./privacy-policy.md` becomes `/legal/privacy`. Return `null` to drop the
   * link and keep its label as plain text.
   */
  resolveHref?: (href: string) => string | null;
}

const HEADING = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const HR = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE = /^ {0,3}(?:```|~~~)/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)\d{1,9}[.)]\s+(.*)$/;
const TABLE_ROW = /^\s*\|/;
const TABLE_SEP = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;
const INDENTED = /^ {4}\S/;

/** True when `line` opens a block other than a paragraph continuation. */
function startsBlock(line: string): boolean {
  return (
    line.trim() === "" ||
    HEADING.test(line) ||
    HR.test(line) ||
    FENCE.test(line) ||
    QUOTE.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line) ||
    TABLE_ROW.test(line)
  );
}

export function parseMarkdown(source: string, options: MdOptions = {}): MdNode[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const nodes: MdNode[] = [];
  let i = 0;
  let previousBlank = true;

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      previousBlank = true;
      i += 1;
      continue;
    }

    const wasBlank = previousBlank;
    previousBlank = false;

    const fence = FENCE.test(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i]!)) body.push(lines[i++]!);
      i += 1; // closing fence (or EOF)
      nodes.push({ kind: "code", value: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(heading[1]!.length, 4) as 1 | 2 | 3 | 4;
      const children = parseInline(heading[2]!, options);
      nodes.push({ kind: "heading", level, id: slugify(inlineText(children)), children });
      i += 1;
      continue;
    }

    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const head = splitRow(lines[i]!).map((cell) => parseInline(cell, options));
      const align = splitRow(lines[i + 1]!).map(alignOf);
      i += 2;
      const rows: MdInline[][][] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) {
        rows.push(splitRow(lines[i++]!).map((cell) => parseInline(cell, options)));
      }
      nodes.push({ kind: "table", align, head, rows });
      continue;
    }

    if (HR.test(line)) {
      nodes.push({ kind: "hr" });
      i += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        body.push(QUOTE.exec(lines[i++]!)![1]!);
      }
      nodes.push({ kind: "blockquote", children: parseMarkdown(body.join("\n"), options) });
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      const [list, next] = parseList(lines, i, options);
      nodes.push(list);
      i = next;
      continue;
    }

    // An indented code block may not interrupt a paragraph or a list item —
    // that is what keeps 4-space list continuations out of <pre>.
    if (wasBlank && INDENTED.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (lines[i]!.trim() === "" || /^ {4}/.test(lines[i]!))) {
        if (lines[i]!.trim() === "" && !/^ {4}/.test(lines[i + 1] ?? "")) break;
        body.push(lines[i++]!.slice(4));
      }
      nodes.push({ kind: "code", value: body.join("\n") });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && !startsBlock(lines[i]!)) paragraph.push(lines[i++]!.trim());
    nodes.push({ kind: "paragraph", children: parseInline(paragraph.join(" "), options) });
  }

  return nodes;
}

/** Parses one list starting at `start`; returns the node and the next index. */
function parseList(
  lines: string[],
  start: number,
  options: MdOptions,
): [Extract<MdNode, { kind: "list" }>, number] {
  const first = BULLET.exec(lines[start]!) ?? ORDERED.exec(lines[start]!)!;
  const ordered = !BULLET.test(lines[start]!);
  const baseIndent = first[1]!.length;
  const items: MdListItem[] = [];
  const buffers: string[][] = [];
  let i = start;

  const flush = () => {
    for (let n = 0; n < buffers.length; n += 1) {
      items[n]!.children = parseInline(buffers[n]!.join(" "), options);
    }
  };

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      // A loose list survives one blank line if the list continues after it.
      const next = lines[i + 1] ?? "";
      const marker = BULLET.exec(next) ?? ORDERED.exec(next);
      if (!marker || marker[1]!.length < baseIndent) break;
      i += 1;
      continue;
    }

    const marker = BULLET.exec(line) ?? ORDERED.exec(line);
    if (marker) {
      const indent = marker[1]!.length;
      if (indent < baseIndent) break;
      if (indent >= baseIndent + 2 && items.length > 0) {
        const parent = items[items.length - 1]!;
        const nested = (parent.list ??= { ordered: !BULLET.test(line), items: [] });
        nested.items.push({ children: parseInline(marker[2]!, options) });
        i += 1;
        continue;
      }
      items.push({ children: [] });
      buffers.push([marker[2]!]);
      i += 1;
      continue;
    }

    if (items.length > 0 && /^\s+\S/.test(line) && !startsBlock(line)) {
      buffers[buffers.length - 1]!.push(line.trim());
      i += 1;
      continue;
    }

    break;
  }

  flush();
  return [{ kind: "list", ordered, items }, i];
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function alignOf(spec: string): MdAlign {
  const left = spec.startsWith(":");
  const right = spec.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

const INLINE_TOKEN =
  "`([^`]+)`|\\*\\*([\\s\\S]+?)\\*\\*|\\*([^*\\s][\\s\\S]*?)\\*|\\[([^\\]]+)\\]\\(([^)\\s]+)\\)|\\{\\{([A-Za-z0-9_]+)\\}\\}";

export function parseInline(source: string, options: MdOptions = {}): MdInline[] {
  const out: MdInline[] = [];
  let cursor = 0;
  // A FRESH regex per call: `parseInline` recurses into the contents of every
  // strong/em/link, and a shared `lastIndex` would have the inner call eat the
  // outer call's position.
  const token = new RegExp(INLINE_TOKEN, "g");

  for (let match = token.exec(source); match; match = token.exec(source)) {
    if (match.index > cursor) push(out, { kind: "text", value: source.slice(cursor, match.index) });
    cursor = match.index + match[0]!.length;

    if (match[1] !== undefined) {
      out.push({ kind: "code", value: match[1] });
    } else if (match[2] !== undefined) {
      out.push({ kind: "strong", children: parseInline(match[2], options) });
    } else if (match[3] !== undefined) {
      out.push({ kind: "em", children: parseInline(match[3], options) });
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const children = parseInline(match[4], options);
      const resolved = options.resolveHref ? options.resolveHref(match[5]) : match[5];
      const href = resolved === null ? null : safeHref(resolved);
      // An unsafe or unresolvable target keeps the label as plain text rather
      // than emitting an anchor nobody vetted.
      if (href) out.push({ kind: "link", href, children });
      else out.push(...children);
    } else if (match[6] !== undefined) {
      out.push({ kind: "placeholder", name: match[6] });
    }
  }

  if (cursor < source.length) push(out, { kind: "text", value: source.slice(cursor) });
  return out;
}

function push(out: MdInline[], node: MdInline & { kind: "text" }) {
  if (node.value === "") return;
  out.push(node);
}

/**
 * Allow-list of link schemes. Everything else — `javascript:`, `data:`, a
 * stray `vbscript:` — is refused, so no parsed document can produce an
 * executable href.
 */
export function safeHref(raw: string): string | null {
  // Whitespace and control characters go first: a `java\nscript:` target is the
  // classic way past a naive scheme test.
  const href = raw.replace(/[\s\u0000-\u001f\u007f]/g, "");
  if (href === "") return null;
  if (href.startsWith("/") || href.startsWith("#")) return href;
  if (/^https?:\/\//i.test(href) || /^mailto:[^@]+@/i.test(href)) return href;
  return null;
}

/** The plain text of an inline run — heading ids, table-cell tests, JSON-LD. */
export function inlineText(nodes: readonly MdInline[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "text":
          return node.value;
        case "code":
          return node.value;
        case "placeholder":
          return placeholderLabel(node.name);
        case "strong":
        case "em":
        case "link":
          return inlineText(node.children);
      }
    })
    .join("");
}

/** `{{LEGAL_ENTITY_NAME}}` → "legal entity name". */
export function placeholderLabel(name: string): string {
  return name.toLowerCase().replace(/_/g, " ").trim();
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Money, counts and dates get `.tnum` (DESIGN.md §3) — but only when the whole
 * cell is numeric, so a sentence containing a year is left alone.
 */
export function isNumericCell(cells: readonly MdInline[]): boolean {
  const text = inlineText(cells).trim();
  if (text === "") return false;
  // Optional currency mark, then digits and separators only — a short unit
  // suffix ("days", "%", "GB") is allowed, prose is not.
  return /^[$€₾]?\s*\d[\d\s.,:/×x+-]*\s*[a-zA-Z%]*$/.test(text);
}
