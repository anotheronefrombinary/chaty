/**
 * The first focusable element on every marketing page: a keyboard-only escape
 * hatch past the masthead. Hidden until focused (no `display: none` — it must
 * stay in the tab order). Flat: the focus ring is the only ring allowed.
 */
export function SkipLink({ label }: { label: string }) {
  return (
    <a
      href="#main"
      className="sr-only rounded-md border border-border bg-card px-4 py-2 text-sm font-medium text-card-foreground outline-none focus-visible:not-sr-only focus-visible:absolute focus-visible:top-3 focus-visible:left-3 focus-visible:z-50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {label}
    </a>
  );
}
