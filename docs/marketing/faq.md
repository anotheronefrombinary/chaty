# FAQ page — copy

> Real prospect questions with honest, specific answers. On the live site this page is itself
> answered by the Chaty agent reading our own docs (SPEC §15.1) — so these answers double as the
> source content the demo agent is grounded in. Keep them factual: anything not yet shipped is
> labelled *(coming)*, never implied as live.
>
> What's live today: the grounded RAG agent (answers, real prices from your catalog, "I don't know"
> + human handoff, free test playground), the website widget, and prepaid credit billing. Orders,
> extra channels, store sync, and human takeover are on the roadmap and marked as such.

---

## Getting started

### What is Chaty, in one sentence?
An AI customer-support agent for online stores: it learns your products and policies, answers your
customers 24/7 in their own language, and hands off to your team the moment it's unsure — without
making anything up.

### How does it learn about my store?
You give it your knowledge in whatever form you have it. Point it at your website and it reads your
pages. Upload PDFs, paste text, add an FAQ, and add your products by CSV or by hand. All of that
becomes the agent's source of truth — the only thing it's allowed to answer from.

### How long does setup take?
About 15 minutes for a working agent. An onboarding wizard walks you through it: enter your business
name and website (we start reading it in the background), confirm the about-text and tone, fill in the
key facts (hours, delivery zones, payment methods), add your products, test it, and copy the embed
snippet.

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
policies, it quotes your documents. And before any factual reply is sent, plain code checks it — every
price has to match a real product, every link has to be one of yours, and it can't invent a discount
or refund. If a draft breaks a rule, it's rewritten or replaced with a handoff. (More in "Is it really
safe to put in front of customers?" below.)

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
of them in the same sentence. There's nothing to configure per language. You manage everything from
one dashboard, which is in English.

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
Today: a fast, branded chat widget on your website. On the roadmap: the same agent answering on
Telegram, WhatsApp, Instagram DMs, and Messenger — one agent brain across every channel, feeding one
inbox. If a specific channel is critical for you, tell us; it helps us prioritize.

### Can it take orders?
That's on the roadmap. When it ships, customers will be able to place an order right in the chat —
Chaty confirms the items, quantities, and address, computes the total from your real prices (never
from the model's arithmetic), and posts the order into your Telegram with Confirm / Ship buttons.
Today the agent answers questions and captures leads/contacts via handoff; it doesn't yet complete
checkout.

### Can it connect to my Shopify or WooCommerce store?
Direct catalog sync for WooCommerce, Shopify, and CS-Cart is on the roadmap — it'll keep your products
and prices in sync automatically. Today you can bring your catalog in by CSV import or add products
manually, and re-imports update in place rather than duplicating.

### Can a human on my team take over a conversation?
Live human takeover inside a shared inbox is on the roadmap. Today, when the agent hands off, you get
an alert (by email, and Telegram notifications are coming) with the customer's contact and the last
few messages, so you can reply directly. When takeover ships, you'll be able to jump into the live
chat and hand it back to the AI when you're done — and human replies never cost credits.

### What AI model does it use? Can I choose?
The default is a fast, cost-effective model (currently GPT-4o mini) served through our own gateway,
which lets us swap or upgrade models by configuration — never by rewriting code — and keep tight cost
and safety controls per business. Model choice is a platform decision tuned against our quality tests;
we're not exposing a frontier-model toggle that would blow up the per-reply economics.

---

## Credits and billing

### How does pricing work?
You buy prepaid packs of credits, and one credit is one AI reply to a customer. No subscriptions, no
per-seat fees, no token math. See the [pricing page](./pricing.md) for packs. Human replies and
playground testing are free.

### What happens when I run out of credits?
Your customers never see an error. The widget switches to a polite "leave your contact and we'll get
back to you" form and captures the details for you. You'll have already received low-balance warning
emails at 10% remaining and at zero, so topping up is one click.

### Do credits expire?
After 12 months. Almost no one reaches it, and we warn you before anything lapses.

### Am I billed per message or per reply?
Per AI reply. A typical customer chat is a handful of replies, not one. Replies that fail before
reaching the customer are refunded automatically.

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
prices, order-taking, and channels. It's the difference between a clever intern who bluffs and one who
says "let me check with the team."

### Who is Chaty for?
Online stores and e-commerce SMBs — especially in Georgia and the region — that field the same
customer questions all day (price, stock, delivery, returns) and want them answered instantly, in the
customer's language, without hiring a night shift.

### What if I get stuck?
Email support is included on every pack, the playground doubles as a self-serve debugging tool (it
shows you exactly why the agent answered the way it did), and early customers get hands-on onboarding —
see our design-partner program.
