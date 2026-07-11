# chaty — DESIGN.md

The brand contract. Every UI surface (admin console, platform console, marketing
site, pricing, widget) and every design skill reads this file. It elevates
chaty's real foundation (Tailwind 4 CSS-first `oklch` tokens in
`apps/web/src/app/globals.css`, Geist + Geist Mono) — it does not replace the
stack. Ship dual-theme (light + dark); dark is the hero.

---

## 1. Essence

**Grounded intelligence for commerce.** chaty is the AI agent that answers a
store's customers from its *real* catalog and knowledge — it never guesses, it
cites, and it sells. The UI must feel the same way it answers:

- **Precise, not busy.** Every number is exact (credits, margin, replies). Data
  is calm, aligned, monospaced where it counts.
- **Alive, not gimmicky.** One signature motion — a soft "thinking" pulse — and
  restrained micro-interactions. Nothing bounces for attention.
- **Quietly premium.** Confident type, generous space, one vivid accent. Reads
  as a tool a serious merchant trusts with revenue — not a toy chatbot.

Anti-goals: generic corporate-blue SaaS, rainbow gradients, glassmorphism soup,
cards-inside-cards-inside-cards, emoji as UI.

---

## 2. Color

`oklch(L C H)`, matching the codebase. The base stays a **warm** near-neutral
(a hair of chroma at H≈285 so grays feel intentional, not dead). The identity is
carried by **one** signature accent — **Iris**.

### Signature — Iris (the "chaty" color)
| Token | Light | Dark | Use |
|---|---|---|---|
| `--brand` | `oklch(0.55 0.23 285)` | `oklch(0.68 0.20 285)` | primary action, active nav, recommended plan, focus ring, the thinking pulse |
| `--brand-strong` | `oklch(0.48 0.24 285)` | `oklch(0.62 0.22 285)` | hover / pressed |
| `--brand-soft` | `oklch(0.96 0.03 285)` | `oklch(0.30 0.08 285)` | tinted surfaces, selected rows, badges |
| `--brand-foreground` | `oklch(0.99 0 0)` | `oklch(0.14 0.02 285)` | text/icon on `--brand` |

Iris is deliberate: violet reads "intelligence" without joining the wall of
support-tool blue, and it sits beautifully next to the money-greens already in
the theme.

### Base (warm neutral ramp)
- Light: `--background oklch(0.99 0.004 285)` · `--foreground oklch(0.17 0.01 285)` · `--card oklch(1 0 0)` · `--muted-foreground oklch(0.52 0.01 285)` · `--border oklch(0.92 0.005 285)`.
- Dark (hero): `--background oklch(0.16 0.008 285)` · `--card oklch(0.20 0.01 285)` · `--foreground oklch(0.97 0.004 285)` · `--border oklch(1 0 0 / 10%)`.

### Signal (semantic — keep, tune to sit under Iris)
| Meaning | Token | Light | Where |
|---|---|---|---|
| Positive / margin / in-stock | `--success` | `oklch(0.60 0.15 150)` | margin ≥ 0, "active" plan, healthy |
| Attention / trial ending | `--warning` | `oklch(0.75 0.16 75)` | trial ending, low credits |
| Negative / destructive | `--destructive` | `oklch(0.58 0.24 27)` | margin < 0, delete, errors |

**Rule:** exactly one Iris CTA per view, and Iris only for *chaty's own*
intent — never for a merchant's brand color inside the widget preview.

---

## 3. Typography

- **Sans (workhorse + display):** **Geist**. Display = Geist at 600–700, tight
  tracking (`-0.02em` to `-0.03em`), large scale. No separate display font —
  scale + weight + tracking do the work.
- **Mono:** **Geist Mono** for every *number that means something* — credits,
  prices, margins, reply counts, IDs, model names. This is a load-bearing brand
  cue: "the agent that gets the numbers right."
- **Scale** (fluid, `clamp`): Display 3.5–5rem / Title 2rem / H2 1.5rem /
  H3 1.25rem / Body 1rem / Small 0.875rem / Micro 0.75rem.
- **Line length** ≤ 68ch for prose. **Leading** 1.5 body, 1.05 display.
- Numbers: `font-variant-numeric: tabular-nums` everywhere numbers align.

---

## 4. Space, shape, elevation

- **Radius:** `--radius: 0.625rem` (up from 0.5 — softer, more premium). Pills
  fully round; cards `--radius`; inputs `--radius`.
- **Spacing:** 4px base; lean on 16 / 24 / 32 / 48 / 64 / 96 for rhythm.
  Generous section padding — let it breathe.
- **Elevation:** near-flat. One soft shadow token
  (`0 1px 2px oklch(0 0 0/.06), 0 8px 24px -12px oklch(0 0 0/.12)`), plus a
  1px border. In dark, elevation = a lighter surface + hairline border, not a
  black shadow. A single **Iris glow** (`0 0 0 1px --brand, 0 8px 40px -8px
  var(--brand)/.35`) is reserved for the recommended plan / focused primary.

---

## 5. Motion

- **Signature — the thinking pulse:** a 1.6s ease-in-out opacity/scale breath on
  live/streaming/AI elements (the send button while replying, the "agent
  active" dot). This is chaty's one recognizable motion. Nothing else pulses.
- **Micro-interactions:** 120–180ms `cubic-bezier(0.2,0.6,0.2,1)` on hover/press
  (translateY(-1px) + shadow lift), 220ms for surfaces entering.
- **Reveal:** scroll-reveal only on marketing (stagger 60ms, 12px rise). None in
  the console — data appears instantly.
- Honor `prefers-reduced-motion`: kill the pulse and reveals, keep state changes.

---

## 6. Surface personalities

- **Marketing / pricing** (dark hero): editorial, confident, spacious. Big Iris
  moments, tabular pricing, social proof. This is where we sell.
- **Admin console** (light default, dark opt-in): calm, dense-but-legible.
  Fixed left rail, KPI row (mono numbers), Iris only on the primary action and
  active nav. Margin green/red is the only other color.
- **Platform console** (dark): the ops cockpit — cross-tenant tables, spark
  bars, margin/cost. Feels like mission control, still calm.
- **Widget:** minimal, fast, adopts the *merchant's* accent (not Iris) — chaty
  gets out of the way. The one place Iris yields.

---

## 7. Product vocabulary (use the real nouns)

Credits (**1 credit = 1 reply**), plans (**Trial / Starter / Pro**), channels
(Widget, Telegram, WhatsApp, Messenger, Instagram), catalog integrations
(WooCommerce, Shopify, CS-Cart), Inbox, Playground, Grounded (cites the
catalog), Margin (credit revenue − true model cost). Never invent features.

---

## 8. Do / Don't

- ✅ One Iris CTA per view · mono for every meaningful number · warm neutrals ·
  generous space · exact data · dark as the hero.
- ❌ Second accent color · gradients as decoration · drop-shadow stacks ·
  center-everything layouts · fake metrics · Iris on merchant/widget surfaces.
