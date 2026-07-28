import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Long-form typography — the wrapper that makes plain semantic HTML readable.
 *
 * Tailwind Typography is NOT installed (and no dependency may be added), so the
 * rules live here as descendant variants over the project's own tokens. Nothing
 * inside needs a class: `ui/prose` styles whatever elements the markdown
 * renderer emits, which keeps that renderer to structure and this file to
 * typography.
 *
 * DESIGN.md: measure capped at 68ch (§3) · flat — the code block and the table
 * separate with a 1px border and a surface-tone step, never a shadow (§4) ·
 * `.tnum` on numeric cells is applied by the renderer, which is the only place
 * that can tell a price from a sentence.
 */
export function Prose({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "max-w-[68ch] text-[0.9375rem] leading-relaxed text-foreground",

        // Headings — scale + weight + tracking, no display face (DESIGN.md §3).
        "[&_h2]:mt-14 [&_h2]:scroll-mt-24 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-[-0.02em] [&_h2]:text-balance sm:[&_h2]:text-2xl",
        "[&_h3]:mt-10 [&_h3]:scroll-mt-24 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:tracking-[-0.01em] sm:[&_h3]:text-lg",
        "[&_h4]:mt-8 [&_h4]:scroll-mt-24 [&_h4]:text-sm [&_h4]:font-medium [&_h4]:tracking-wide [&_h4]:text-muted-foreground",
        "[&>*:first-child]:mt-0",

        // Body.
        "[&_p]:mt-4 [&_p]:text-pretty",
        "[&_strong]:font-semibold [&_strong]:text-foreground",
        "[&_em]:italic",

        // Lists — hanging markers, generous line spacing.
        "[&_ul]:mt-4 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:mt-4 [&_ol]:list-decimal [&_ol]:pl-5",
        "[&_li]:mt-2 [&_li]:pl-1 [&_li]:marker:text-muted-foreground",
        "[&_li_ul]:mt-2 [&_li_ol]:mt-2",

        // Links: the accent, and a visible focus ring (the one sanctioned ring).
        "[&_a]:text-brand [&_a]:underline [&_a]:underline-offset-4 [&_a]:decoration-brand/40 [&_a:hover]:decoration-brand",
        "[&_a]:rounded-sm [&_a:focus-visible]:outline-none [&_a:focus-visible]:ring-2 [&_a:focus-visible]:ring-ring [&_a:focus-visible]:ring-offset-2 [&_a:focus-visible]:ring-offset-background",

        // Code — Geist Mono, the tone step instead of elevation.
        "[&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]",
        "[&_pre]:mt-6 [&_pre]:overflow-x-auto [&_pre]:rounded-[var(--radius)] [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/40 [&_pre]:p-4 [&_pre]:text-xs [&_pre]:leading-relaxed",
        "[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[0.95em]",

        // Quotes — a hairline, not a tinted card.
        "[&_blockquote]:mt-6 [&_blockquote]:border-l-2 [&_blockquote]:border-brand/50 [&_blockquote]:pl-5 [&_blockquote]:text-muted-foreground",
        "[&_blockquote_p]:mt-2 [&_blockquote>p:first-child]:mt-0",

        // Tables — full width of the measure, hairline rows.
        "[&_table]:mt-6 [&_table]:w-full [&_table]:border-collapse [&_table]:text-sm",
        "[&_th]:border-b [&_th]:border-border [&_th]:py-2 [&_th]:pr-4 [&_th]:text-left [&_th]:align-top [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-wide [&_th]:text-muted-foreground [&_th]:uppercase",
        "[&_td]:border-b [&_td]:border-border [&_td]:py-2 [&_td]:pr-4 [&_td]:align-top",
        "[&_tr:last-child_td]:border-b-0",

        "[&_hr]:my-10 [&_hr]:border-border",
        className,
      )}
      {...props}
    />
  );
}
