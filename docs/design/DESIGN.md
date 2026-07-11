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
cites, and it sells. The UI feels the same way it answers:

- **Precise, not busy.** Every number is exact (credits, margin, replies), calm,
  aligned, monospaced where it counts.
- **Alive, not gimmicky.** One signature motion — a soft "thinking" pulse — and
  restrained micro-interactions. Nothing bounces for attention.
- **Flat & quietly premium.** No drop-shadows. Depth comes from a 1px border and
  a surface-tone step, one vivid accent, and generous space. A tool a serious
  merchant trusts with revenue — not a toy chatbot.

Anti-goals: generic corporate-blue SaaS, gradients as decoration, drop-shadow
stacks / glassmorphism, cards-inside-cards, emoji as UI.

---

## 2. Color — one knob

The base is a **warm** near-neutral (a whisper of chroma at the brand hue, at
near-zero chroma, so grays read chosen — never tinted). Identity is carried by
**one** signature accent — **Emerald**.

### SINGLE SOURCE OF TRUTH
The entire accent is driven by **one line** in `globals.css`:

```css
--brand-hue: 160;   /* Emerald. Teal 195 · Cobalt 255 · Coral 35 · Amber 78 */
```

Everything — buttons, links, focus ring, badges, selected rows, the pulse, and
the neutral bias — derives from `--brand-hue` via `oklch()` + `color-mix()`. To
reskin the whole product, change that one value. Only the accent's base L/C is
set per theme (`--brand`); the rest (`--brand-strong` hover, `--brand-soft`
tint, `--brand-foreground`) is derived, so there is nothing else to hand-tune.

| Token | Role |
|---|---|
| `--brand` | primary action, active nav, recommended plan, focus ring, links, the pulse |
| `--brand-strong` | hover / pressed (derived: darker in light, lighter in dark) |
| `--brand-soft` | tinted surfaces, selected rows, badges (derived from `--brand` + `--card`) |
| `--brand-foreground` | text/icon on `--brand` |

**Emerald + green semantics:** `--success` (positive margin / in-stock) is also
green (H150) — kept distinct by *role*, not hue: the brand is a **filled**
accent on interactive things (buttons, links), success is a **tint** on status.
If they ever read muddy together, nudge `--brand-hue` bluer (→ 168) or `--success`
yellower (→ 145).

### Base & semantic
- Neutrals: warm, near-zero chroma at `--brand-hue`; cards stay pure white (light).
- Signal (fixed meaning, independent of the knob): `--success` (margin ≥ 0),
  `--warning` (trial ending / low credits), `--destructive` (margin < 0, delete).

**Rule:** exactly one filled-accent action per view; the accent is only for
*chaty's own* intent — never for a merchant's brand color in the widget preview.

---

## 3. Typography

- **Sans (workhorse + display):** **Geist**. Display = Geist 600–700, tight
  tracking (`-0.02` to `-0.03em`), large scale. Scale + weight + tracking do the
  work — no separate display font.
- **Mono:** **Geist Mono** for every *number that means something* — credits,
  prices, margins, reply counts, IDs, model names. Use the `.tnum` helper. A
  load-bearing brand cue: "the agent that gets the numbers right."
- **Scale** (fluid `clamp`): Display 3.5–5rem / Title 2rem / H2 1.5 / H3 1.25 /
  Body 1 / Small 0.875 / Micro 0.75rem. Prose ≤ 68ch. `text-wrap: balance` on
  headings. `tabular-nums` wherever digits align.

---

## 4. Space, shape, elevation — FLAT

- **No box-shadows.** Depth = a **1px border** (`--border`) + a **surface-tone
  step**: in light, white `--card` on off-white `--background`; in dark, a
  lighter `--card` on darker `--background`. Popovers/dialogs separate via a
  solid border + distinct `--popover`/overlay, not a shadow. (The only
  box-shadow the stack emits is Tailwind's focus-**ring** — an accessibility
  outline, not elevation.)
- **Radius:** `--radius: 0.625rem`. Pills fully round; cards/inputs `--radius`.
- **Spacing:** 4px base; lean on 16 / 24 / 32 / 48 / 64 / 96 for rhythm.
  Generous section padding — let it breathe.

---

## 5. Motion

- **Signature — the thinking pulse (`.chaty-pulse`):** a scale + fade **ghost
  ring** on a pseudo-element (background + `transform: scale` + opacity — no
  box-shadow) on live/streaming/AI elements (the agent-active dot). chaty's one
  recognizable motion; nothing else pulses.
- **Micro-interactions:** 120–180ms `cubic-bezier(0.2,0.6,0.2,1)` on hover;
  buttons take a tactile `active:translate-y-px` press (no shadow lift).
- **Reveal:** scroll-reveal only on marketing (stagger 60ms, 12px rise). None in
  the console — data appears instantly.
- Honor `prefers-reduced-motion` (globally guarded in `globals.css`): kill the
  pulse + reveals, keep state changes.

---

## 6. Surface personalities

- **Marketing / pricing** (dark hero): editorial, confident, spacious. Big
  accent moments, tabular pricing, social proof. Where we sell.
- **Admin console** (light default, dark opt-in): calm, dense-but-legible. Fixed
  left rail, KPI row (mono numbers), accent only on the primary action + active
  nav. Margin green/red is the only other color.
- **Platform console** (dark): the ops cockpit — cross-tenant tables, spark bars,
  margin/cost. Mission control, still calm.
- **Widget:** minimal, fast, adopts the *merchant's* accent (not chaty's) — chaty
  gets out of the way. The one place the brand yields.

---

## 7. Product vocabulary (use the real nouns)

Credits (**1 credit = 1 reply**), plans (**Trial / Starter / Pro**), channels
(Widget, Telegram, WhatsApp, Messenger, Instagram), catalog integrations
(WooCommerce, Shopify, CS-Cart), Inbox, Playground, Grounded (cites the
catalog), Margin (credit revenue − true model cost). Never invent features.

---

## 8. Do / Don't

- ✅ One filled-accent action per view · `.tnum` mono for every meaningful number ·
  warm neutrals · flat (border + surface tone) · generous space · exact data ·
  dark as the hero · reskin via the single `--brand-hue`.
- ❌ Box-shadows / drop-shadows / glows · a second accent color · gradients as
  decoration · center-everything layouts · fake metrics · the accent on
  merchant/widget surfaces.
