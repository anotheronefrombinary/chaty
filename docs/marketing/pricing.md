# Pricing page — copy

> Customer-facing pricing. The unit is deliberately **replies, not tokens** (SPEC §5: "Businesses
> understand replies; nobody understands tokens"). Positioning anchors to value — replies handled,
> orders captured, hours saved — never to model internals (SPEC §17.1).
>
> **The real model has two parts** (SPEC §5.1 + §11.5): a **plan** is the access layer (which
> channels and store syncs you may connect, seats, catalog size, shared inbox) and carries a monthly
> credit allowance; **prepaid credit packs** are the usage meter on top. This page publishes both.
>
> **Single sources of truth — do not retype numbers here without changing them there:**
> plans live in `packages/core/src/plans/config.ts` (`PLANS`), packs in
> `packages/core/src/billing/packs.ts` (`CREDIT_PACKS`). The live page reads them server-side via
> `lib/marketing/pricing-source.ts` (planned) and formats with the unit-tested `formatPlanPrice()`, so the
> published page cannot drift from actual entitlements.
>
> **All prices below are still stamped PLACEHOLDER in config and MUST be signed off before
> publishing** — willingness-to-pay is an open question the pilots exist to answer. Until sign-off
> the page renders an "Indicative — confirming before launch" badge and emits **no** offers JSON-LD,
> so no placeholder price is ever cached by a search engine. Currency is USD; whether to also show
> GEL/EUR is an open business decision (flagged — `PLANS.currency` is `"usd"` for a Georgian market).

---

## Hero

**Eyebrow:** Pricing

**Headline:**
# Pay for replies. Nothing you can't understand.

**Subhead:**
No per-seat tax, no per-agent fee, no token math. Pick a plan for what you want to connect — it comes
with a monthly allowance of replies — and **one credit is one AI reply to one of your customers.**
That's the whole model. Testing is free, human replies are free, and top-up credits are yours to use
as your customers arrive, not on a use-it-or-lose-it clock.

**Primary CTA:** `Start free`
**Secondary CTA:** `Talk to us about volume`

---

## The three plans

*(Prices are indicative — confirming before launch. Every plan includes the website widget, the free
playground, the grounding guards, and unlimited products' worth of documents; what changes is what
you can connect and how much of it.)*

### Trial
**$0** · 14 days · 200 replies included

Everything you need to see whether the agent earns its keep, before a card is involved. Bring up to
50 products by CSV or by hand, put the widget on your site, connect your Telegram bot, and watch it
answer.

- 200 AI replies over 14 days
- Website widget + Telegram
- Up to 50 products · 1 seat
- Free playground testing
- No store sync, no shared inbox

`Start free`

---

### Starter ⭐ *Recommended*
**$29 / month** · 2,000 replies included

The everyday plan for a working shop. Sync WooCommerce or Shopify so your prices and stock stay
right without you touching anything, and put your team in the shared inbox to take over a chat when
it matters.

- 2,000 AI replies every month
- Website widget + Telegram + WhatsApp *(WhatsApp waiting on Meta App Review)*
- WooCommerce **or** Shopify catalog sync — 1 connection
- Shared inbox with human takeover — human replies cost 0 credits
- Up to 1,000 products · 3 channels · 3 seats

`Choose Starter`

---

### Pro
**$99 / month** · 10,000 replies included

For high-volume stores and multi-channel support. Every store platform, every channel we run, and
room for a real team.

- 10,000 AI replies every month
- Every channel: website, Telegram, WhatsApp, Instagram, Messenger *(the three Meta channels are
  built and waiting on Meta App Review)*
- WooCommerce, Shopify **and** CS-Cart — up to 5 catalog connections
- Shared inbox with human takeover
- Up to 100,000 products · 10 channels · 10 seats

`Choose Pro`

---

**Under-plans line:**
Bigger than Pro, or a custom arrangement? `Contact us` — we'll sort it.

**CTA behaviour note (build):** plan buttons route to **signup**, not to a checkout session — the
payment gateway isn't wired yet and `/api/admin/plan/change` can legitimately answer
`gateway_pending`. Never render a Buy button that dead-ends.

---

## Compare plans

*(This table is **generated** on the live page by iterating `PLAN_CHANNELS`,
`INTEGRATION_PLATFORMS`, `PLAN_BOOLEAN_FEATURES` and `PLAN_LIMIT_KEYS` and labelling with the
existing `CHANNEL_LABELS` / `INTEGRATION_LABELS` / `FEATURE_LABELS` / `LIMIT_LABELS` maps in
`lib/plan.ts`. The copy below is the drafting mirror — if it disagrees with the render, config
wins.)*

| | Trial | Starter | Pro |
|---|---|---|---|
| Monthly price | $0 (14 days) | $29 | $99 |
| Included replies / month | 200 | 2,000 | 10,000 |
| Website widget | ✓ | ✓ | ✓ |
| Telegram | ✓ | ✓ | ✓ |
| WhatsApp | — | ✓ *pending Meta review* | ✓ *pending Meta review* |
| Instagram | — | — | ✓ *pending Meta review* |
| Messenger | — | — | ✓ *pending Meta review* |
| WooCommerce sync | — | ✓ | ✓ |
| Shopify sync | — | ✓ | ✓ |
| CS-Cart sync | — | — | ✓ |
| Playground | ✓ | ✓ | ✓ |
| Shared inbox / human takeover | — | ✓ | ✓ |
| Connected channels | 1 | 3 | 10 |
| Catalog connections | 0 | 1 | 5 |
| Products | 50 | 1,000 | 100,000 |
| Team seats | 1 | 3 | 10 |

**Footnote under the table:** WhatsApp, Instagram and Messenger are **built and merged** — the
connections are held dormant until Meta App Review clears. Where your plan shows ✓, the day review
passes they switch on with no work on your side. A connection you set up in the meantime does count
against your channel limit while it waits.

---

## Top-up credit packs

**Section heading:** Busy month? Top up. Credits stack.

**Body:**
Your plan's allowance refreshes every billing month. If your customers turn up faster than that, buy
a prepaid pack — the credits land in the same balance as your monthly allowance and add to it. There
are no separate buckets: every reply draws from the balance oldest credits first. No plan change, no
renegotiation.

| Pack | Credits | Price | Per reply |
|---|---|---|---|
| **500 credits** | 500 | **$10** | $0.020 |
| **2,000 credits** ⭐ | 2,000 | **$30** | $0.015 |
| **10,000 credits** | 10,000 | **$120** | $0.012 |

*(Indicative — confirming before launch. Prices come from `CREDIT_PACKS`; the server always
re-derives the amount and the granted credits from a pack id, never from anything the browser sends.)*

**Micro:** Buy any pack whenever you like. There's no lock-in on packs and no expiry surprise — see
"Do credits expire?" below.

---

## What one reply is worth (value framing)

**Section heading:** It's not "credits." It's your support desk.

**Body:**
Think in outcomes, not units:

- **Replies handled.** Every credit is a customer question answered instantly, 24/7, in their own
  language — a question your team didn't have to stop and answer.
- **Hours saved.** The repetitive "how much is delivery to Batumi?" / "is this in stock?" / "what's
  your return policy?" questions are most of a support day. Chaty takes those off your plate so your
  people handle the conversations that actually need a human.
- **Orders closed.** Chaty doesn't just answer — it takes the order in the chat, with every total
  recomputed on our server from your real catalog and confirmed against a signed token. And when it
  genuinely can't help, it captures the contact and alerts you instead of losing the customer to a
  dead-end chat.

**Callout:**
A single missed customer costs more than a whole pack of replies. Chaty is the cheapest full-time
member of your team.

---

## What counts as a credit (and what's free)

**Section heading:** Exactly what you're charged for

| Action | Cost |
|---|---|
| An AI reply to a customer | **1 credit** |
| Testing in the playground | **Free** |
| A human on your team replying (takeover) | **Free** |
| A reply that fails before it reaches the customer | **Free** — automatically refunded |
| The "leave your contact" form when you're out of credits | **Free** |
| Adding products, syncing your store, re-crawling your site | **Free** |
| An order previewed or created in chat | **Free** — you pay for the reply, not the order |

**Note:** You're charged per *reply*, not per conversation and not per message the customer sends. One
customer chat is usually a handful of replies, not one. The same rule holds on every channel — a
Telegram reply and a website reply cost exactly the same one credit.

---

## Pricing FAQ

**How do plans and credits fit together?**
The plan is the access layer: which channels and store syncs you can connect, how many seats and
products you get, whether you have the shared inbox — plus a monthly allowance of replies. Credits
are the meter that allowance is denominated in. Most stores never buy a pack; packs exist so a good
month doesn't force a plan change.

**Do credits expire?**
Not at month end — unused allowance stays in your balance. Every credit, whether it came from your
monthly allowance or from a pack you bought, lasts 12 months from the day it landed, and the balance
is always spent oldest first. In practice almost nobody hits the 12-month mark; it exists so unused
balances don't sit on our books forever, and we'll always warn you before anything expires.

**What happens when I run out of credits?**
Nothing breaks and your customers never see an error. The widget switches to a polite "leave your
details and we'll get back to you" form and captures the contact for you. You'll have already had a
low-balance email at 10% remaining and another at zero, so a top-up is one click away.

**Am I charged per message or per conversation?**
Per **AI reply**. If a customer sends three messages and the agent answers three times, that's three
credits. A back-and-forth chat is typically a handful of credits, not one.

**Are human replies charged?**
No. When someone on your team takes over a conversation — from the shared inbox or straight from
Telegram — the AI pauses and those replies are free. You only pay for AI replies. The shared inbox is
on Starter and Pro.

**Does a Telegram conversation cost more than a website one?**
No. One AI reply is one credit on every channel.

**What if the AI gives a bad answer — do I still pay?**
If a reply fails before it's ever sent to the customer, it's refunded automatically — you're never
billed for a reply that didn't land. If a reply is sent but you're unhappy with its quality, tell us:
every reply is logged with the exact data it used and which guard verified each number, so we can
debug exactly what happened.

**Can I change plans or buy more credits anytime?**
Yes. Move up or down a plan whenever you like, and buy any pack whenever you like — credits stack.

**Do you offer a free trial?**
Yes: 14 days and 200 replies on the Trial plan, no card. On top of that, playground testing is always
free on every plan, so you can keep refining your agent without spending a credit.

**What currency do you charge in, and is there VAT?**
Prices are shown in USD. Tax handling and any GEL/EUR display depend on our payment setup — see the
current checkout for exact totals. *(Flagged for finalization.)*

---

## Final CTA

**Headline:** Try it free. Pay only when it starts working for you.

**Primary CTA:** `Start free`
**Secondary CTA:** `See how the grounding works →` *(links to trust section / FAQ)*
