# FAQ page — copy

> Real prospect questions with honest, specific answers. On the live site this page is itself
> answered by the Chaty agent reading our own docs (SPEC §15.1) — so these answers double as the
> source content the demo agent is grounded in. Keep them factual: never imply something ships that
> doesn't.
>
> **What's live today (refreshed 2026-07-28):** the grounded RAG agent (answers, real prices from
> your catalog, "I don't know" + human handoff, free playground), the website widget, the **Telegram
> channel**, **in-chat orders**, **human takeover in a shared inbox**, **catalog sync for
> WooCommerce / Shopify / CS-Cart**, the **v1.3 catalog** (category tree, brands, galleries, tags,
> price tiers, six promotion types + coupons, translations), plans, and prepaid credits.
>
> The **only** unshipped surface is WhatsApp / Instagram / Messenger: built and merged, held dormant
> until Meta App Review clears. Say **"built — waiting on Meta App Review"**, never "coming soon".
>
> This file is the **drafting source**; the runtime FAQ is typed i18n content so it participates in
> the build-time translation guarantee and can emit `FAQPage` JSON-LD.

---

## Getting started

### What is Chaty, in one sentence?
An AI customer-support agent for online stores: it learns your products and policies, answers your
customers 24/7 in their own language, and hands off to your team the moment it's unsure — without
making anything up.

### How does it learn about my store?
You give it your knowledge in whatever form you have it. If you're on WooCommerce, Shopify or
CS-Cart, connect the store and your products, variants, categories, brands, images and prices sync
straight in and stay in sync. Otherwise: point it at your website and it reads your pages, import a
CSV, upload PDFs, paste text, add an FAQ, or add products by hand. All of that becomes the agent's
source of truth — the only thing it's allowed to answer from.

### How long does setup take?
About 15 minutes for a working agent. An onboarding wizard walks you through it: enter your business
name and website (we start reading it in the background), confirm the about-text and tone, fill in the
key facts (hours, delivery zones, payment methods), connect your store or add your products, test it,
and copy the embed snippet.

### Do I need a developer?
No. Going live is a single line of code you paste into your site — and if you'd rather not touch it,
there's a "send this to my developer" button that emails the snippet with instructions. Everything
else is point-and-click in the dashboard.

### Can I test it before real customers see it?
Yes, and you should. The playground lets you chat with your own agent privately, and every answer
shows exactly which product or document it used — so you can see it's grounded, find gaps in your
content, and fix them before you embed. Testing is free and doesn't cost credits.

---

## How the agent behaves

### Will it make up prices or answers?
No — this is the core of how Chaty is built. The AI is never allowed to state a price, stock status,
or product detail from its own memory; those come only from a live lookup in your catalog. For
policies, it quotes your documents. And before any factual reply is sent, plain code checks it — in
about a millisecond — against the exact data the agent was allowed to see in that conversation: every
price has to trace back to a real catalog row (a number nothing backs is caught as `price_unbacked`,
and a real price quietly rounded into a different one as `price_laundered`), every link has to be one
of yours, and it can't invent a discount or refund. Factual replies are buffered until the check
passes, so an unverified number never reaches a customer mid-stream; a draft that breaks a rule is
rewritten or replaced with a handoff. (More in "Is it really safe to put in front of customers?"
below.)

### What happens when it doesn't know the answer?
It says so — honestly — and offers to connect the customer with a human, collecting their email or
phone first so you can follow up. It will not guess. Every one of these misses also lands on your
dashboard as a "knowledge gap," so you can see the real questions customers ask that your content
doesn't cover yet and fix them in one click.

### Is it really safe to put in front of customers? Who's liable if it's wrong?
Chaty is engineered specifically to avoid the failure that creates liability — an AI inventing a
policy or price. Prices come only from your catalog, policies only from your documents, unknowns get
an honest "I'm not sure" plus a human handoff, and a code-level check vets every factual reply before
it's sent. That said, the agent answers from *the knowledge you give it*, so you're responsible for
keeping that knowledge accurate, and our terms make clear that AI answers are informational and a
human handoff is always available. The guards dramatically reduce the risk; you stay in control of the
facts.

### What languages does it support?
The agent replies in whatever language the customer writes in — Georgian, Russian, English, or a mix
of them in the same sentence. There's nothing to configure per language. Search works across scripts
too: a customer who types `kaba` still matches your `კაბა` listing (and vice versa), because we
romanize Georgian↔Latin in retrieval and test it on every build. That's script matching, not
translation — an English query won't match an unrelated Georgian word. You can also translate product
names and descriptions per language. You manage everything from one dashboard, which is in English.

### Can I control its tone and brand?
Yes. Set the brand color, the welcome message, the launcher icon, and the tone (friendly, formal,
concise — your call). Customers see *your* assistant. Any tenant instructions you write are checked
against the ground rules, so you can't accidentally tell it to do something unsafe like "always say
it's in stock."

### Does it tell customers they're talking to an AI?
Yes, by default. A small "You're chatting with an AI assistant" line shows in the widget. It's honest,
it builds trust, and it aligns with new EU transparency rules for AI (the EU AI Act, Article 50, which
requires that people be told when they're interacting with an AI). You can adjust the wording.

---

## Channels, orders, and integrations

### Where does the agent work — what channels?
Live today: a fast, branded chat widget on your website, and Telegram through your own BotFather bot.
Same agent brain, same knowledge, one inbox. WhatsApp, Instagram DMs and Messenger are **built and
merged but waiting on Meta App Review** — we're not going to switch them on for you until Meta says
we may. Where your plan includes them, they'll switch on without any work on your side.

### Can it take orders?
Yes — this ships today. A customer places an order right in the chat: Chaty confirms the items,
quantities and address, then **previews** the order with every line total, discount, coupon and
delivery fee recomputed on our server from your real catalog (never from the model's arithmetic).
Only after the customer confirms — against a signed, single-use token that binds the confirmation to
exactly the preview they saw — is the order actually **created**. It lands in your dashboard and in
your Telegram with Confirm / Ship buttons. Payment capture happens the way it does today in your
store; Chaty owns the conversation and the order record, not the card.

### Can it connect to my Shopify or WooCommerce store?
Yes. Direct catalog sync for **WooCommerce, Shopify and CS-Cart** is live — products, variants,
prices, stock, categories, brands and images stay in sync automatically, and re-syncs update in place
rather than duplicating. CSV import and manual entry still work if you're not on one of those
platforms. Store sync is on the Starter plan (WooCommerce or Shopify) and Pro (all three).

### Does it understand my categories, brands and discounts?
Yes. The catalog carries a real category tree, brands, image galleries, tags, related products,
customer price tiers, and six kinds of promotion — percent off, amount off, buy-X-get-Y, cart
percent, cart amount and free shipping — plus coupon codes. The pricing engine computes the price,
and the code-level guards then re-verify that whatever the agent said traces back to it, so the agent
can neither invent a discount nor forget a real one. Product names and descriptions can be translated
per language.

### Can a human on my team take over a conversation?
Yes. Your team can jump into a live conversation from the shared inbox or straight from the Telegram
thread; the AI pauses the moment a human speaks and resumes on your word. When the agent hands off on
its own, you also get an alert with the customer's contact and the last few messages. **Human replies
never cost credits.** The shared inbox is on the Starter and Pro plans.

### What AI model does it use? Can I choose?
The default is a fast, cost-effective model (currently GPT-4o mini) served through our own gateway,
which lets us swap or upgrade models by configuration — never by rewriting code — and keep tight cost
and safety controls per business. Model choice is a platform decision tuned against our quality tests;
we're not exposing a frontier-model toggle that would blow up the per-reply economics.

---

## Credits and billing

### How does pricing work?
Two parts. Your **plan** is the access layer — which channels and store syncs you can connect, how
many seats and products you get, whether you have the shared inbox — and it includes a monthly
allowance of replies (Trial $0 for 14 days / 200 replies · Starter $29 / 2,000 · Pro $99 / 10,000).
**Credits** are the meter: one credit is one AI reply to a customer. If a busy month outruns your
allowance, top up with a prepaid pack ($10 / 500, $30 / 2,000, $120 / 10,000) — credits stack. No
per-seat fees, no token math. See the [pricing page](./pricing.md). Human replies and playground
testing are free. *(Prices are indicative until launch sign-off.)*

### Which plan do I need for Telegram, or for store sync?
Telegram is on every plan, Trial included. Store sync starts at Starter (WooCommerce or Shopify, one
connection); Pro adds CS-Cart and up to five connections. The shared inbox with human takeover is
Starter and up. WhatsApp is granted from Starter and Instagram/Messenger from Pro — all three switch
on when Meta App Review clears.

### What happens when I run out of credits?
Your customers never see an error. The widget switches to a polite "leave your contact and we'll get
back to you" form and captures the details for you. You'll have already received low-balance warning
emails at 10% remaining and at zero, so topping up is one click.

### Do credits expire?
Not at month end — unused allowance stays in your balance. Every credit, from your monthly allowance
or from a pack you bought, lasts 12 months from the day it landed, and your balance is spent oldest
first. Almost no one reaches that mark, and we warn you before anything lapses.

### Am I billed per message or per reply?
Per AI reply, on every channel — a Telegram reply and a website reply each cost exactly one credit. A
typical customer chat is a handful of replies, not one. Replies that fail before reaching the
customer are refunded automatically, and human takeover replies are free.

---

## Data, privacy, and security

### Do you train your models on my data or my customers' conversations?
No. Your content and conversations are used to run *your* agent, not to train models. We use AI
providers under zero-retention, no-training terms, and we mask customer emails and phone numbers
before they're sent to the model (except where an order flow genuinely needs them).

### Is my data separated from other businesses'?
Yes — strictly, and at the database level. Every business's data is isolated by row-level security so
that one business's account can never read another's. This isn't an afterthought; tenant isolation is
enforced structurally and tested on every change.

### Will you sign a Data Processing Agreement (DPA)?
Yes. When Chaty handles your customers' data, we act as your data processor and you're the controller,
so a written processing agreement is exactly right — it's what GDPR Article 28 requires and what
Georgia's data-protection law expects of a processor. Our DPA covers processing only on your
instructions, confidentiality, security measures, sub-processors, and return/deletion of data when you
leave.

### Can I delete a customer's data on request (right to be forgotten)?
Yes. There's a per-customer delete path that scrubs that person's conversations, messages, and any
stored profile/memory. Data-retention windows are configurable, and old conversations are purged
automatically on your schedule.

### Where is my data hosted?
On managed infrastructure with automated, point-in-time backups (the billing ledger is a source of
truth, so it's protected accordingly). Credentials and connection secrets are encrypted at rest.

---

## Why Chaty

### How is this different from ChatGPT or a generic chatbot?
A generic chatbot answers from a giant general model and will confidently invent your prices and
policies — which is a liability, not a feature. Chaty is the inverse: it can only tell customers
what's true about *your* store, it refuses to guess and hands off instead, it checks every factual
reply in code before sending, and it's built for e-commerce specifically — real product lookups, real
prices, real promotions, orders taken in the chat with server-recomputed totals, store sync, and a
shared inbox your team can step into. It's the difference between a clever intern who bluffs and one
who says "let me check with the team."

### Who is Chaty for?
Online stores and e-commerce SMBs — especially in Georgia and the region — that field the same
customer questions all day (price, stock, delivery, returns) and want them answered instantly, in the
customer's language, without hiring a night shift.

### What if I get stuck?
Email support is included on every plan, the playground doubles as a self-serve debugging tool (it
shows you exactly why the agent answered the way it did), and early customers get hands-on onboarding —
see our design-partner program.
