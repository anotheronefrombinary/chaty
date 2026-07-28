# Landing page — copy

> Conversion-oriented copy for the chaty.ge front page, section by section, ready to drop into
> components. Centerpiece is the product demoing itself: a scripted transcript by default, with a
> "Try it live" handoff to the **real** widget on a seeded Demo Shop, so a visitor experiences the
> agent in the first ten seconds without signing up (SPEC §15.1). Copy is English (the admin UI is
> English, §12); the product itself is bilingual — the agent replies in whatever language the
> customer writes, Georgian included.
>
> **Truth note (refreshed 2026-07-28).** Shipped and sellable today: the grounded RAG agent
> (answers, real prices from your catalog, "I don't know" + human handoff, free playground), the
> embeddable website widget, the **Telegram channel**, **in-chat orders** (two-phase
> preview → create, server-recomputed totals, HMAC-signed confirmation token), **human takeover**
> in a shared inbox (human replies cost 0 credits), **catalog sync for WooCommerce, Shopify and
> CS-Cart**, and the **v1.3 catalog** (category tree, brands, galleries, tags, product relations,
> price tiers, six promotion types + coupon codes, translations). Plans + prepaid credits are both
> live.
>
> The **only** thing still held back is WhatsApp / Instagram / Messenger: the code is built and
> merged, and the connections stay dormant until Meta App Review clears. Label them
> **"Built — waiting on Meta App Review"** everywhere, never "coming soon". Prices in this doc are
> read from `packages/core/src/plans/config.ts` and `packages/core/src/billing/packs.ts` — both
> still stamped PLACEHOLDER, so the page renders an "Indicative — confirming before launch" badge
> and emits no offers JSON-LD until sign-off.

---

## 1. Hero

**Eyebrow:** Grounded AI support for online stores

**Headline:**
# Customer-support AI that answers from *your* store — and never makes it up.

**Subhead:**
Sync your catalog, add your policies, test it, paste one line of code on your site. Chaty answers
your customers' questions, quotes real prices straight from your catalog, takes the order, and hands
off to your team the moment it isn't sure. Live in about 15 minutes.

**Primary CTA:** `Start free`
**Secondary CTA:** `Try it live →` *(swaps the scripted transcript for the real Demo Shop widget)*

**Under-CTA microcopy:**
No signup needed. That transcript is real output from our **Demo Shop** — press "Try it live" and
you're talking to the same agent your customers would get. Ask it a price, delivery to your city,
what's in stock, or place a test order.

**Trust strip (small, under the fold line):**
Answers only from your data · Says "I don't know" instead of guessing · Tells customers it's an AI ·
Speaks your customer's language, Georgian included

---

## 2. The problem (short, sets up the differentiator)

**Section heading:** Most "AI chatbots" will confidently lie to your customers.

**Body:**
Bolt a generic chatbot onto your store and it will happily invent a delivery price, promise a refund
policy you never wrote, or recommend a product you don't sell. That's not a bug you can prompt away —
it's how general chatbots work. And it's your business on the hook: in a widely-cited case, an airline
was held legally responsible for a policy its chatbot simply made up.

**Turn line:**
Chaty is built the opposite way — it can only tell customers what's actually true about your store.

---

## 3. How it works — three steps

**Section heading:** From your website to a working agent in three steps

**Intro line:** No AI expertise, no code beyond a single copy-paste.

**Step 1 — Bring your catalog and your knowledge**
Connect WooCommerce, Shopify or CS-Cart and your products, variants, categories, brands, images and
prices sync straight in. No store platform? Point Chaty at your website and it reads your pages, or
import a CSV, upload a PDF, paste your policies. Your prices, stock, delivery zones and FAQs become
the agent's single source of truth.

**Step 2 — Test it in the playground**
Chat with your own agent before a single customer sees it. Every answer shows its work — which
product row or document paragraph it used, and which guard verified each number — so you can trust
it, spot gaps, and fill them. Testing is free and costs no credits.

**Step 3 — Embed it, and add Telegram**
Copy one line of code onto your site (or hit "send to my developer"). Your branded chat bubble goes
live. Connect your own BotFather bot and the same agent answers on Telegram too — one brain, one
inbox.

**Step CTA:** `Build your agent →`

---

## 4. What it can do

**Section heading:** One agent, the whole front line of support

**Intro line:** Trained on your store, honest by design, ready around the clock.

### Card 1 — Answers questions
Prices, stock, delivery, returns, sizing, "do you have this in blue?" — Chaty pulls the real answer
from your catalog and documents and replies in the customer's own language. Product recommendations
come with the name, the real price, and a working link to the product.

### Card 2 — Takes orders, end to end
Customers place an order inside the chat. Chaty confirms items, quantities and address, then runs a
two-phase flow: it **previews** the order — every line total, discount and delivery fee recomputed on
our server from your catalog, never from the model's arithmetic — and only **creates** it once the
customer confirms against a signed token, so nothing can be reworded between preview and purchase.
The order lands in your dashboard and in your Telegram with Confirm / Ship buttons.

### Card 3 — Knows when to get a human — and hands the keyboard over
When a customer is upset, asks for a person, or asks something your knowledge doesn't cover, Chaty
doesn't bluff. It collects their email or phone and alerts your team. Your team can then jump into
the live conversation from the shared inbox or straight from Telegram — the AI pauses the moment a
human speaks, and resumes on your word. **Human replies cost 0 credits.**

### Card 4 — Prices your promotions correctly
Percentage and amount discounts, buy-X-get-Y, cart-level discounts, free shipping, coupon codes,
customer price tiers — six promotion types, applied by our pricing engine and then re-verified in
code before the reply is sent. The agent can't invent a discount, and it can't forget a real one.

### Card 5 — Website and Telegram today
A fast, branded widget on your website, plus the same agent on your own Telegram bot, feeding one
inbox. **WhatsApp, Instagram DMs and Messenger are built and waiting on Meta App Review** — the day
that clears, they turn on for your account without any work on your side.

---

## 5. The trust section — grounded, won't make things up

*(This is the SPEC §16 groundedness story in plain language — the core reason to choose Chaty. Give
it real estate.)*

**Section heading:** It can't make things up. That's the whole point.

**Lead:**
"Grounded" isn't a promise in our marketing — it's how the product is engineered. Four layers, each
one removing a way an AI could invent something, so honesty isn't left to hope.

**Pillar 1 — Prices and stock come only from your catalog.**
The model is never allowed to state a price, a stock status, or a product detail from its own memory.
Every one of those comes from a live lookup in your data. If a product isn't there, Chaty says so and
offers alternatives — it never conjures one.

**Pillar 2 — For policies, it quotes your documents — or admits it doesn't know.**
Delivery, returns, warranty, hours: Chaty searches your actual documents. If the answer isn't in
there with enough confidence, it doesn't guess. It says *"I'm not sure — want me to connect you with
the team?"* and offers a human. A wrong answer is worse than an honest "let me check."

**Pillar 3 — Every reply is checked by code before it's sent.**
After the AI drafts a factual answer and before your customer sees a single word, plain code inspects
it — in about a millisecond: every price must trace back to a specific catalog row it was allowed to
see this conversation, every link must be one of yours, and no discount, refund or guarantee can
appear unless it's genuinely in your policies or your promotions. A draft that quotes a number
nothing backs is caught by name (`price_unbacked`), and so is one that quietly rounds a real price
into a different one (`price_laundered`). Factual replies are buffered until the check passes, so an
unverified number never reaches a customer mid-stream. Code can't hallucinate.

**Pillar 4 — "I don't know" makes your agent smarter every week.**
Every question Chaty couldn't answer becomes a gap on your dashboard — the real questions your
customers are asking that your content doesn't cover yet. Approve a suggested answer in one click and
the agent knows it forever. Your support gets better from real conversations, with you — never the
model — as the source of truth.

**Closer line:**
The result: an agent you can put in front of customers without lying awake wondering what it might
have promised them.

---

## 6. Built for how you actually sell

**Section heading:** Made for e-commerce, made for Georgia and beyond

**Three quick points (icon + line):**

- **Speaks your customer's language.** Georgian, Russian, English, or a mix in one sentence — Chaty
  replies in whatever the customer writes. Search works across scripts: a customer who types
  `kaba` still finds your `კაბა` listing, and one who types `კაბა` finds it spelled either way —
  Georgian↔Latin romanization we test on every build.
  You manage everything from one clean English dashboard, and you can translate product names and
  descriptions per language.
- **Your brand, your voice.** Set the color, the welcome message, and the tone. Customers see your
  assistant, not ours. A small "You're chatting with an AI assistant" line is on by default — honest
  with customers, and aligned with new EU transparency rules for AI (EU AI Act, Article 50).
- **Isolated and private by design.** Every business's data is walled off at the database level. We
  don't train models on your data, and we'll sign a data processing agreement (DPA).

---

## 7. Pricing teaser

**Section heading:** A plan for access. Credits for usage.

**Body:**
Two simple parts. Your **plan** decides what you can connect — channels, store syncs, seats, catalog
size — and includes a monthly allowance of replies. **Credits** are the meter: one credit is one AI
reply to a customer. Need more than your allowance in a busy month? Top up with a prepaid pack;
credits stack and don't reset on a monthly clock. Testing in the playground is always free, and when
a human on your team takes over a chat, that costs nothing.

**Teaser tiers (indicative pricing — confirming before launch):**

| Plan | Per month | Included replies | Where it runs |
|---|---|---|---|
| **Trial** | $0 for 14 days | 200 | Website widget + Telegram |
| **Starter** ⭐ | $29 | 2,000 | Adds WooCommerce or Shopify sync, shared inbox, 3 seats |
| **Pro** | $99 | 10,000 | All store syncs, every channel, 10 seats |

**Micro:** Run out? Your widget never shows an error — it politely takes the customer's contact
details and alerts you. You get a heads-up email well before zero.

**CTA:** `See full pricing →`

---

## 8. FAQ teaser

**Section heading:** Questions? Ask the agent that answers them.

**Body:**
Our own FAQ page is powered by Chaty — the same product, reading our own docs. Ask it anything about
setup, privacy, languages, or how the grounding works, and watch it answer (and offer a human when it
can't).

**CTA:** `Open the FAQ →`

---

## 9. Final CTA

**Headline:** Give your store an agent that's honest by design.

**Subhead:**
Sync your catalog, test it free, go live in about 15 minutes. Fourteen days and 200 replies before
you decide anything.

**Primary CTA:** `Start free`
**Secondary CTA:** `Book a 20-minute setup call` *(design-partner concierge — see outreach doc)*

**Reassurance line:** Free to test · One line of code to embed · Prepaid credits, no lock-in.

---

## Footer utility copy

- **Tagline:** Chaty — grounded AI support for online stores.
- **Nav:** Product · Pricing · FAQ · Log in · Start free
- **Legal:** Terms · Privacy · DPA · © Chaty, [ENTITY NAME], Tbilisi, Georgia *(confirm legal entity — flag)*
