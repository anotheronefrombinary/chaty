import * as React from "react";

import {
  isNumericCell,
  placeholderLabel,
  type MdInline,
  type MdNode,
} from "@/lib/marketing/md";

/**
 * Renders the closed `MdNode` union as elements — the only consumer of
 * `lib/marketing/md.ts`.
 *
 * There is no `dangerouslySetInnerHTML` here and there cannot be one: the
 * parser has no raw-HTML node, so every string reaches the DOM as a React text
 * child and is escaped. Typography comes from the surrounding `ui/prose`; this
 * file adds only what the markup itself cannot know — heading anchors, `.tnum`
 * on numeric table cells (DESIGN.md §3), and the marker on a `{{PLACEHOLDER}}`
 * the founder/counsel has not filled in yet.
 */

export function Markdown({
  nodes,
  placeholderPrefix,
}: {
  nodes: readonly MdNode[];
  /** Visually-hidden prefix read before an unresolved placeholder. */
  placeholderPrefix: string;
}) {
  return (
    <>
      {nodes.map((node, index) => (
        <Block key={index} node={node} placeholderPrefix={placeholderPrefix} />
      ))}
    </>
  );
}

function Block({
  node,
  placeholderPrefix,
}: {
  node: MdNode;
  placeholderPrefix: string;
}) {
  const inline = (children: readonly MdInline[]) => (
    <Inline nodes={children} placeholderPrefix={placeholderPrefix} />
  );

  switch (node.kind) {
    case "heading": {
      // The page owns the only <h1> — `md.ts` lifts the document's `# Title`
      // out of the body for exactly that reason. A stray in-body `#` demotes
      // to <h2> instead of minting a second h1 (one h1 per page, no skipped
      // levels), which also keeps the contents rail's h2/h3 outline honest.
      const Tag = (["h2", "h2", "h3", "h4"] as const)[node.level - 1]!;
      return <Tag id={node.id}>{inline(node.children)}</Tag>;
    }

    case "paragraph":
      return <p>{inline(node.children)}</p>;

    case "list": {
      const Tag = node.ordered ? "ol" : "ul";
      return (
        <Tag>
          {node.items.map((item, index) => (
            <li key={index}>
              {inline(item.children)}
              {item.list ? (
                <Block
                  node={{ kind: "list", ordered: item.list.ordered, items: item.list.items }}
                  placeholderPrefix={placeholderPrefix}
                />
              ) : null}
            </li>
          ))}
        </Tag>
      );
    }

    case "blockquote":
      return (
        <blockquote>
          <Markdown nodes={node.children} placeholderPrefix={placeholderPrefix} />
        </blockquote>
      );

    case "table":
      return (
        <div className="w-full overflow-x-auto">
          <table>
            <thead>
              <tr>
                {node.head.map((cell, index) => (
                  <th key={index} style={alignOf(node.align[index])}>
                    {inline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td
                      key={index}
                      // Numbers that mean something are monospaced and aligned.
                      className={isNumericCell(cell) ? "tnum whitespace-nowrap" : undefined}
                      style={alignOf(node.align[index])}
                    >
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

    case "code":
      return (
        <pre>
          <code>{node.value}</code>
        </pre>
      );

    case "hr":
      return <hr />;
  }
}

function Inline({
  nodes,
  placeholderPrefix,
}: {
  nodes: readonly MdInline[];
  placeholderPrefix: string;
}) {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.kind) {
          case "text":
            return <React.Fragment key={index}>{node.value}</React.Fragment>;

          case "strong":
            return (
              <strong key={index}>
                <Inline nodes={node.children} placeholderPrefix={placeholderPrefix} />
              </strong>
            );

          case "em":
            return (
              <em key={index}>
                <Inline nodes={node.children} placeholderPrefix={placeholderPrefix} />
              </em>
            );

          case "code":
            return <code key={index}>{node.value}</code>;

          case "link": {
            const external = /^https?:/i.test(node.href);
            return (
              <a
                key={index}
                href={node.href}
                {...(external ? { rel: "noopener noreferrer", target: "_blank" } : {})}
              >
                <Inline nodes={node.children} placeholderPrefix={placeholderPrefix} />
              </a>
            );
          }

          case "placeholder":
            return (
              <span
                key={index}
                className="rounded-sm border border-dashed border-warning/70 bg-warning/10 px-1 text-warning-foreground"
              >
                <span className="sr-only">{placeholderPrefix} </span>
                {placeholderLabel(node.name)}
              </span>
            );
        }
      })}
    </>
  );
}

function alignOf(align: "left" | "center" | "right" | undefined) {
  return align && align !== "left" ? { textAlign: align } : undefined;
}
