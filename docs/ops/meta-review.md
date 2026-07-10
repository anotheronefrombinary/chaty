# Meta (WhatsApp / Messenger / Instagram) Onboarding & App-Review Runbook

**Owner:** founder + integrator · **Scope:** SPEC §11.1 (channel integrations), §11.6 (channels land Phase 3, weeks 12–17), §13 ("submit early") · **Status:** planning
**Last verified against Meta docs:** 2026-07-10. Meta changes this process frequently — re-check every URL in the [Sources & re-verify list](#sources--re-verify-list) before you act on any dated claim below. Do a 30-minute Meta changelog review monthly (SPEC §17 risk register already commits to this).

> **This runbook is not code.** It coordinates the two Meta approval clocks against the build so the code-independent one starts as early as possible. The Data Deletion Callback endpoint, the webhook verification handler, and the channel adapters themselves are built by the code process — this doc tells them *what Meta requires* and *when*.

---

## 0. TL;DR — the one thing that must happen this week

Meta approval is **two independent tracks with different dependencies** (SPEC §11.1 makes this split load-bearing; conflating them hides the real critical path):

| Track | What it checks | Depends on code? | When to start |
|---|---|---|---|
| **A — Business Verification** | That chaty is a real, registered legal entity | **No** | **NOW** — it runs on Meta's multi-week external clock (5–15 business days *if documents are clean*, longer with any back-and-forth). It is the gate that App Review's Advanced Access waits on. |
| **B — App Review (Advanced Access)** | That the messaging permissions actually work, shown in a screencast | **Yes** — needs a working webhook→reply demo | Phase 3 (week 12+), once a minimal channel adapter exists. Budget **at least one rejection cycle**. |

**Critical dependency:** App Review cannot *grant Advanced Access* until Business Verification is complete. So Track A is the true long-pole. **If Business Verification has not already been started, it is the single most urgent Meta action right now — start it before Phase 3, ideally today.** SPEC §11.1 and §17.4 both say week 0–1; we are ~week 4–5, so it is already late.

**Before anything else, read §1 — there is a January 2026 policy that decides whether chaty is even allowed on WhatsApp.**

---

## 1. GATE ZERO — the January 15, 2026 WhatsApp general-purpose-AI-chatbot ban

**This is a hard, current, business-critical policy. Verify chaty's positioning against it before investing a day in WhatsApp.**

Meta announced (Oct 15, 2025; effective **Jan 15, 2026**) that **general-purpose AI chatbots are banned from the WhatsApp Business Platform**. The ban applies to **new API users registering on or after Oct 15, 2025** — chaty is a brand-new registrant, so **it applies to us**.

**What is banned:** open-ended, LLM-powered assistants that support open-domain conversation, are *not restricted to a specific business process*, and function as a general AI assistant distributed through WhatsApp (the ChatGPT / Perplexity / Copilot-on-WhatsApp pattern).

**What is explicitly still allowed — and this is exactly chaty:** AI built for **specific, structured business tasks**. Meta names these use cases as permitted: **customer service (FAQ, ticket classification, issue escalation), order management (inquiries, modifications, cancellations, logistics/tracking), appointments/reservations, transaction notifications, identity/security codes.**

**What this means for us — required positioning (do all of these):**
- In every WhatsApp App Review justification, the Meta app "AI usage" disclosure, and the ToS, describe chaty as an **AI customer-service and sales agent scoped to each merchant's own catalog, policies, and orders** — never as a "general assistant" or "ChatGPT for business." Use Meta's own words ("customer service," "order management").
- The agent is already grounded and scoped (SPEC §4/§7/§16: it answers only from the tenant's products and knowledge base, refuses out-of-scope questions, and escalates to a human). **That groundedness is now a compliance asset, not just a quality feature — say so in the submission.** It is the concrete evidence that chaty is task-restricted, not open-domain.
- Do **not** market or ship any "ask me anything" mode on WhatsApp. The smalltalk path (§16.2) is fine; an open-domain knowledge assistant is not.
- Messenger and Instagram DM are governed by the Messenger/IG Platform policy, not this WhatsApp rule — but the same "be a business tool, not a general chatbot, don't spam, honour opt-out and the 24h window" spirit applies. Position consistently everywhere.

> **FLAG (founder + legal):** confirm we are comfortable that chaty's WhatsApp offering is framed strictly as merchant-scoped customer service / order management, and that no tenant can repurpose their WhatsApp number as a general assistant. This is a policy-eligibility question, not just marketing copy — getting it wrong risks WABA suspension. See flags list at end.

---

## 2. Prerequisites (do these in week 0–1; several are founder-only)

You need all of these *before* you can start Business Verification or add channel products. Most are code-independent.

1. **A registered legal entity.** Meta Business Verification checks a real, registered business against official documents. A sole individual with no registration will struggle. Decide the Georgian entity form (Individual Entrepreneur / ინდ. მეწარმე vs LLC / შპს) — this is the same decision that gates Stripe/payment-processor and billing (SPEC §13 open decisions). **FLAG (founder).**
2. **A Meta Business Portfolio** (Business Manager / business.facebook.com) owned by that entity. Enter the **exact** legal name and registered address — they must byte-match the documents you'll upload (§4.2).
3. **A Meta Developer app of type "Business"** (developers.facebook.com → My Apps → Create App → "Business"). One app can serve **Messenger + Instagram together**; WhatsApp is a separate product added to the same app or its own app (see §5). Link the app to the Business Portfolio.
4. **Domain verification for `chaty.ge`** in the Business Portfolio (Business Settings → Brand Safety → Domains; add the DNS TXT / meta-tag). We already own chaty.ge + Cloudflare (per project memory), so this is quick and lets you use a `you@chaty.ge` address for the verification code and privacy-policy hosting.
5. **A business email at `@chaty.ge`** (Virtualmin mail we already run) — used for the identity confirmation code in Business Verification, and it reads as more legitimate than a gmail address.
6. **Public legal URLs live and reachable** — produced by the legal agent, not by this runbook, but Track B is blocked without them:
   - **Privacy Policy URL** (must explain what data is processed and how a user requests deletion),
   - **Terms of Service URL**,
   - **Data Deletion**: either a **Data Deletion Callback URL** (a webhook Meta pings when a user removes the app / requests deletion — this is what lets the app go **Live**) **or** a **Data Deletion Instructions URL**. The callback is the more robust option and is effectively required to switch the app out of Development mode. *(The callback endpoint itself is built by the code process; this runbook only records that Meta requires it and that the URL must be pasted into App Dashboard → Settings → Basic.)*
   - Confirm these are hosted on `chaty.ge` (or app subdomain) and return 200 publicly — Meta's reviewer will open them.

---

## 3. Access model — why chaty specifically needs App Review at all

Meta has two access levels. Understanding which one applies is the whole reason App Review is unavoidable for us:

- **Standard Access** — your app talks only to **your own** business assets (a Page/IG account/WABA you own or have a role on). **No App Review required.** This is **Development mode**, and it is exactly how we build and **record the screencasts**: connect chaty's *own* test Page, test IG account, and test WhatsApp number, and demo the full flow with no approval needed.
- **Advanced Access** — your app serves **other businesses'** Pages / IG accounts / WABAs that you don't own. **chaty is multi-tenant, so this is our production requirement.** Advanced Access requires **App Review + completed Business Verification.**

So the plan writes itself: **build and demo under Standard Access (Dev mode) on our own assets → submit for Advanced Access → after approval, onboard real client assets.** You never need a paying client's account to get through review.

Dependency chain to internalise: **Business Verification (Track A) → Advanced Access approval (Track B) → flip app to Live → onboard tenants.** `business_management` is a stated dependency permission for `pages_messaging`, `pages_show_list`, and `instagram_manage_messages` — call it out in the submission.

---

## 4. TRACK A — Business Verification (start NOW; code-independent)

### 4.1 Where & how
Business Portfolio → **Business Settings → Security Center → Business Verification → Start Verification.** Steps: (1) confirm business details, (2) select document type + upload, (3) receive an identity confirmation code (email at your verified domain / phone / SMS / WhatsApp), (4) submit and wait.

### 4.2 The rule that causes most rejections
The **legal business name** and either the **registered address or business phone** must appear **together on the same document**, and must **exactly match** what you typed into the Business Portfolio. A name on one page and address on another, or a trading name ≠ registered name, gets rejected. Fix the Business Portfolio details to match the document *before* submitting.

### 4.3 Accepted documents (pick one that cleanly shows name + address together)
- Government-issued **business registration / incorporation extract** (for Georgia: the extract from the **National Agency of Public Registry (NAPR, napr.gov.ge)** — an extract for the ინდ. მეწარმე / შპს). This is the strongest single document.
- **Business bank statement** issued within the last 12 months, showing business name + registered address.
- A recent (last 12 months) **utility bill** (electricity/gas/water/landline) in the business name at the registered address.
- A **business license / tax registration** issued by a government authority.
Documents must be current (not expired) and legible.

### 4.4 Georgia-specific caveat — language of documents ⚠️
Meta's supported document languages are: Arabic, Bengali, English, French, German, Greek, Hebrew, Hindi, Indonesian, Italian, Japanese, Korean, Malaysian, Mandarin, Polish, Portuguese, Russian, Spanish, Thai, Turkish, Vietnamese. **Georgian (ქართული) is NOT on the list.**
- A NAPR extract issued in Georgian may be **rejected for language**. **Obtain the extract in English if NAPR offers it, or get a certified/notarised English (or Russian) translation** attached. Budget a few days and a small cost for this. **FLAG (founder):** confirm you can produce an English-language or certified-translated registration extract — this is the most likely Georgia-specific snag.

### 4.5 Timeline & handling
- **5–15 business days** for a clean submission; longer for restricted verticals, high-volume periods, or any document issue. Treat "unknown, could be 3+ weeks" as your planning assumption.
- Meta may come back asking for a different document or a correction. **Respond within 1–2 days** — the clock effectively resets on each round, so latency here is pure schedule risk.
- Business Verification also unlocks Advanced-Access eligibility broadly and (later) raises the Tech-Provider onboarding cap (§7).

**Bottom line:** nothing about Track A needs the widget, billing, or channel code. Every day it's not started is a day added to the Phase-3 critical path.

---

## 5. TRACK B — App Review per channel (Phase 3; needs working code)

For each permission you request, Meta wants three things: a **screencast** showing the exact end-to-end user journey for *that* permission, a **written use-case justification**, and (for advanced) **≥1 successful real API call** logged for that permission before/at submission. Below, per channel: the exact permissions, the justification text to adapt, and the screencast script.

### 5.1 WhatsApp — WhatsApp Business Cloud API

**Model (SPEC §11.1, line 727):** in v1 the merchant connects **their own** WhatsApp number — they supply the access token + `phone_number_id`; chaty receives message webhooks and replies via the Graph API; **Meta's per-conversation fees bill to the merchant's WABA, not to chaty.** (Embedded Signup so clients connect in-app = the later Tech-Provider polish, §7.)

**Permissions to request (Advanced Access):**
| Permission | Why chaty needs it |
|---|---|
| `whatsapp_business_messaging` | Send and receive messages on the connected number (the core of the product). |
| `whatsapp_business_management` | Read/manage the WABA and phone number; **required for the Tech-Provider/Embedded-Signup path** (§7). Needed at Advanced Access before self-serve client onboarding. |
| `business_management` | Access the client's business assets on their behalf; dependency for the above in a multi-tenant/Tech-Provider setup. |

**Also required for a live number (not App-Review permissions, but production gates):**
- **Register the phone number** in the WABA and complete **display-name review** (Meta reviews the business display name; can take up to a few days and can be rejected for name-policy reasons — the *merchant's* name, in the v1 own-number model).
- Verify the WABA's business (Business Verification, Track A) for messaging tier / production sending.
- Respect the **24-hour window** and use approved **message templates** for anything outside it (§6).

**Screencast script (record in Dev mode on chaty's own test number):**
1. Show a real phone with WhatsApp open, messaging chaty's test business number.
2. Customer sends an inbound message (e.g. "Do you have the leather boots in size 42, and what's delivery to Batumi?").
3. Cut to chaty's server/logs or admin inbox showing the **inbound webhook received** (`messages` webhook field on the WABA).
4. Show chaty's agent generating a grounded reply (product + policy from the tenant's own data — reinforces the §1 "task-specific, not general-purpose" framing).
5. Show the **outbound reply delivered back into the WhatsApp chat** on the phone, within the 24h window.
6. Optionally show human-handoff/escalation to demonstrate the "issue escalation" allowed use case.

**Note on Tech-Provider two-video review (§7):** if/when you submit under the Embedded-Signup/Tech-Provider track, Meta asks for **two** videos — (1) a message created and sent from your app and received in the WhatsApp client, and (2) your app being used to **create a message template.** Have a template-creation UI ready before that submission.

**Written justification (adapt):** "chaty is a multi-tenant AI **customer-service and order-management** assistant. Each merchant connects their own WhatsApp Business number. When a customer messages the merchant, chaty receives the webhook and replies with answers grounded strictly in that merchant's product catalog and policies, and escalates to a human when needed. chaty is scoped to each merchant's business process and is **not** a general-purpose assistant (per Meta's Jan 2026 WhatsApp AI policy)."

### 5.2 Messenger (Facebook Pages)

**One app serves Messenger + Instagram.** Uses **Facebook Login for Business** so a merchant grants chaty access to their Page.

**Permissions to request (Advanced Access):**
| Permission | Why chaty needs it |
|---|---|
| `pages_messaging` | Send/receive messages on the merchant's Page (core). |
| `pages_show_list` | Let the merchant pick which of their Pages to connect. |
| `pages_manage_metadata` | Subscribe the Page to message webhooks. |
| `pages_read_engagement` | Read Page/message context needed to respond. |
| `business_management` | Serve Pages the app doesn't own (multi-tenant). Stated **dependency** of `pages_messaging`/`pages_show_list` — call it out. |

**Requires:** the connecting user must have the **MESSAGING** and **MODERATE** Page tasks; app in Live mode; Business Verification done.

**Screencast script (Dev mode, chaty's own test Page):**
1. Show the OAuth/**Facebook Login for Business** consent screen where a Page admin selects the Page and grants the listed permissions.
2. From a *different* Facebook user, send a message to that Page in Messenger.
3. Show chaty's webhook receiving the inbound message.
4. Show chaty's agent reply delivered back into the Messenger thread.
5. Show escalation-to-human (allowed use case) if convenient.

**Justification (adapt):** same customer-service framing as §5.1, s/WhatsApp number/Facebook Page/.

### 5.3 Instagram DM

**Two possible flows — choose deliberately:**

- **(Recommended) Instagram API with Instagram Login** — the merchant logs in with their **Instagram** professional account directly; **no linked Facebook Page required.** Simpler for merchants who run IG but not a FB Page. Scopes:
  | Permission | Why |
  |---|---|
  | `instagram_business_basic` | Read the IG professional account profile/basics. |
  | `instagram_business_manage_messages` | Send/receive Instagram DMs (the DM unlock — without it the messages endpoint returns a permissions error). |
  | `instagram_business_manage_comments` | *Only if* you add comment-trigger automation (defer for v1). |

  > Note the scope rename: the old `business_basic` / `business_manage_messages` values were deprecated (Jan 27, 2025) in favour of the `instagram_business_*` names above. Use the new names.

- **(Legacy) Instagram via Facebook Login** — IG account linked to a FB Page, Page access token. Scopes: `instagram_basic`, `instagram_manage_messages`, `pages_manage_metadata`, `pages_show_list`. Use this only if you're already deep in the Messenger/Page flow and want one identical Page-token path for both. **For a clean IG-only merchant, prefer the Instagram-Login flow.** **FLAG (integrator decision):** pick one IG flow before building the adapter — it changes the OAuth code and the exact permissions submitted.

**Extra IG review requirements Meta enforces (2025–26 cycle is stricter):**
- Handle the **`message_deletions` webhook** — when an IG user deletes a message, delete your stored copy within your retention window. (Code process — but the review checks for it.)
- A **human-agent escalation path** for users who send help-seeking language — chaty already has `request_human_handoff` (§4); demo it.
- Opt-out honoured; 24h window honoured (§6).

**Screencast script (Dev mode, chaty's own test IG professional account):**
1. Show the Instagram-Login (or FB-Login) consent screen granting the messaging scope.
2. From another IG account, DM the connected business account.
3. Show chaty's webhook receiving the DM.
4. Show chaty's grounded reply delivered back into the Instagram DM thread.
5. Show handoff/escalation.

**Justification (adapt):** customer-service framing; add "chaty implements the `message_deletions` webhook to delete stored copies when users delete messages, and provides human-agent escalation."

### 5.4 Submission mechanics (all channels)
- App Dashboard → **App Review → Permissions and Features** → find each permission → **Request Advanced Access** → attach screencast + justification.
- Make **≥1 successful real API call** with each requested permission *before* submitting (Meta logs it within ~2 days and expects to see it). Do a real send + receive on the test asset first.
- Fill the **App Dashboard → Settings → Basic**: Privacy Policy URL, Terms URL, Data Deletion (callback or instructions) URL, app icon, category. Incomplete Basic settings block submission.
- Screencasts: screen-record at readable resolution, show URLs/handles on screen, keep each focused on **one permission's** journey end-to-end, narrate or caption each step. Vendors report rejections for **incomplete screencasts, missing opt-out, and inadequate webhook handling** — over-show rather than under-show.
- **Request only permissions you actually use.** Asking for extras is a common rejection trigger. (Defer `instagram_business_manage_comments`, publishing scopes, etc. until you ship those features.)

---

## 6. The 24-hour window rule — implications for chaty

WhatsApp, Messenger, and Instagram all restrict **free-form business-initiated messages to within 24 hours of the customer's last message.** Outside that window you may only send **pre-approved message templates** (WhatsApp) / are otherwise restricted (Messenger/IG have their own message-tag/window rules).

**Why this is mostly a non-issue for chaty v1, and where it bites:**
- chaty's whole model is **reactive**: a customer messages the merchant, chaty replies. Every reply is inside the 24h window by construction. ✅ No template needed for the core product.
- **It bites the moment you add anything proactive/outbound** (SPEC §11.1 flags exactly this): abandoned-cart nudges, "your order shipped," re-engagement, low-stock alerts, broadcast marketing. Those are **outside the window → require approved WhatsApp templates** (and template categories: marketing vs utility vs authentication, each with policy + pricing implications), and Meta's per-conversation billing applies to the merchant's WABA.
- **Handoff timing risk:** if a human agent replies to a handoff **more than 24h** after the customer's last message, that reply may be blocked as free-form. Surface the window state in the inbox (§11.4) so agents know when a template is required. Low priority for v1, real for Phase 2 inbox.

**Action for now:** none in code — just do **not** promise merchants outbound/marketing messaging until templates + the window are handled. Note it in sales positioning.

---

## 7. Tech Provider / Embedded Signup — the later self-serve path (post-launch polish)

**v1 (Phase 3):** merchants connect their own number/Page/IG manually (paste token + id, or a basic OAuth). Fine for the first handful of pilot clients. Ship this first.

**Later:** become a **Meta Tech Provider** and add **Embedded Signup** — a Meta-hosted flow launched from chaty's dashboard that auto-provisions the client's WhatsApp assets (WABA + number) without them touching Meta's console. This is the scalable onboarding SPEC §11.1 calls "a later polish step."

Key facts to plan around:
- **Tech Provider vs Solution Partner:** a **Tech Provider** offers software and has **no credit line** — clients pay Meta directly for API usage; chaty only bills for its own app. This **matches SPEC §11.1's model** (per-conversation fees bill to the client's WABA). A **Solution Partner** must hold and share a line of credit — we do **not** want that; stay a Tech Provider.
- **Requires** `whatsapp_business_management` **Advanced Access** to access clients' WABAs via Embedded Signup.
- **Onboarding throughput cap:** by default you can onboard **up to 10 new business customers per rolling 7-day window.** After you complete **Business Verification + App Review + Access Verification**, this **auto-raises to 200 / 7-day window.** So finishing Track A + Track B is also what unlocks scale here.
- The Tech-Provider App Review wants the **two videos** noted in §5.1 (send-a-message + create-a-template).

**Don't block launch on this.** It's a growth/scale investment for after the first paying clients validate the channel.

---

## 8. Week-by-week critical-path schedule (Meta steps mapped against the build)

Week numbers are the SPEC project timeline (Phase 3 = weeks 12–17, SPEC §10/§11.6). We are currently ~**week 4–5** (widget + billing building now). Meta's clocks run in the background of Phases 1–2 so Phase 3 spends its time on *code + screencast*, never waiting on verification.

| Week | Build (context) | Meta / this runbook's actions | Track |
|---|---|---|---|
| **0–1** (should be done; if not, **do immediately**) | Core RAG agent (shipped) | Register legal entity · create Business Portfolio · create Business-type app · **verify chaty.ge domain** · **START Business Verification** (Track A) | **A** |
| **~4–5 (NOW)** | Widget + billing | **Catch-up if §2/§4 not started — this is the urgent bit.** Chase any Meta document request within 1–2 days. Legal agent finalises Privacy/ToS/Data-Deletion URLs and publishes them on chaty.ge. Confirm §1 positioning. | A |
| **6–11** | Phase 2: orders, inbox, Telegram, catalog sync | Business Verification **completes** in this window (respond fast to any Meta query). Confirm Access-Verification prerequisites. Keep app in **Dev mode**. Code process wires the **Data Deletion Callback** endpoint + webhook signature verification (`X-Hub-Signature-256`, SPEC §17.7). Decide the **Instagram flow** (§5.3) and **WhatsApp own-number vs Embedded-Signup** for v1. | A |
| **12** | **Phase 3 starts.** Telegram bot (no Meta review). Begin WhatsApp adapter. | Connect chaty's **own test WhatsApp number** in Dev mode → build minimal webhook→agent→reply → **record WhatsApp screencast** → make the ≥1 real API call → **submit WhatsApp App Review** (`whatsapp_business_messaging` + `whatsapp_business_management` + `business_management`). Register test number + start display-name review. | **B** |
| **13** | WhatsApp adapter hardening · start Messenger/IG adapter | On chaty's **own test Page + test IG account** (Dev mode) build the minimal flows → **record Messenger + Instagram screencasts** → real API calls → **submit Messenger** (`pages_messaging` + deps) **and Instagram** (`instagram_business_manage_messages` + `instagram_business_basic`) **App Reviews.** | **B** |
| **14** | Adapters feature-complete · inbox integration | **Rejection-cycle buffer #1.** Read any rejection reason literally, fix the exact gap (usually screencast completeness / opt-out / webhook handling), **re-record, resubmit.** Verify Business Verification is **APPROVED** — Advanced Access can't be granted without it. | B |
| **15–16** | Polish, pilot onboarding | **Rejection-cycle buffer #2** (assume you need it — SPEC §11.1 budgets ≥1 cycle). On approval: **flip app to Live**, switch permissions to **Advanced Access**, onboard first real pilot client number/Page/IG. | B |
| **16–17** | Phase 3 close | All three channels live for pilot merchants. Begin **Tech-Provider + Embedded-Signup** design (§7) as a post-launch track; request `whatsapp_business_management` Advanced Access scale + Access Verification to lift the onboarding cap to 200/7-day. | (later) |
| **Post-launch** | Scale | Tech Provider approval, Embedded Signup GA, message-template support if/when outbound features ship (§6). | (later) |

**The one hard ordering constraint:** `Business Verification (start week 0–1) → completes by ~week 11 → App Review Advanced Access granted (weeks 13–16)`. If verification slips, App Review approval slips with it even if the code and screencasts are perfect. **That is why Track A cannot wait for Phase 3.**

---

## 9. Rejection-cycle playbook (assume you'll use it at least once)

1. **Read the rejection reason literally.** Meta cites the specific permission and gap. Don't re-guess the whole submission.
2. **Most common fixes:** screencast doesn't show the full end-to-end journey for *that* permission → re-record showing inbound → webhook → reply on-screen; missing opt-out/consent step; inadequate `message_deletions`/data-deletion handling (IG/FB); requested a permission you don't visibly use → drop it; Basic-settings URL missing or 404.
3. **Fix exactly the cited gap, resubmit.** Each channel/permission is reviewed somewhat independently — a Messenger rejection doesn't sink WhatsApp.
4. **Keep Business Verification green** — an Advanced-Access grant silently waits on it.
5. **Timebox:** treat each cycle as ~3–7 days of Meta turnaround. Two cycles is why §8 buffers weeks 14–16.

---

## 10. Flags — decisions needing a human (founder / legal)

These are business/legal calls this runbook cannot make; they gate the Meta clocks. See the companion checklist for the actionable list.

1. **Legal entity readiness (blocks everything).** Is a registered Georgian entity (ინდ. მეწარმე / შპს) in place, with the founder as an authorised representative, and does its registered name/address exactly match what will go in the Meta Business Portfolio? — *founder.*
2. **English / translated registration document.** Can we obtain the NAPR registration extract in **English**, or must we commission a **certified translation** (Georgian isn't a Meta-supported document language)? Budget days + cost. — *founder.*
3. **§1 WhatsApp AI-policy positioning.** Sign-off that chaty is framed and operated strictly as merchant-scoped customer-service / order-management (task-specific), never a general-purpose assistant, and that no tenant can repurpose their number as one. Legal + policy-eligibility question. — *founder + legal.*
4. **Privacy Policy / ToS / Data-Deletion URLs** live on chaty.ge and worded to Meta's bar (explain data processing + deletion path; provide either a Data Deletion **Callback** or **Instructions** URL). Being produced by the legal agent — confirm published and reachable before Track B. — *legal.*
5. **Instagram flow choice** (Instagram-Login vs Facebook-Login-linked) and **WhatsApp v1 model** (manual own-number vs early Embedded Signup). Affects which permissions are submitted and the adapter code. — *integrator, but founder should know it changes scope.*
6. **WhatsApp per-conversation costs** bill to the *merchant's* WABA in the v1 model — confirm this is communicated in merchant onboarding/ToS so clients aren't surprised. — *founder.*

---

## Sources & re-verify list

Meta changes these pages often — re-open before acting. Verified 2026-07-10.

- WhatsApp Cloud API get started — https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started
- WhatsApp Business Platform overview / solution providers — https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/overview
- Become a Tech Provider — https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers
- WhatsApp Embedded Signup — https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview
- Messenger Platform overview — https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview
- Messenger + IG Messaging policy — https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy
- Instagram API with Instagram Login — https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/
- Permissions reference — https://developers.facebook.com/docs/permissions/
- App Review submission guide — https://developers.facebook.com/docs/resp-plat-initiatives/individual-processes/app-review/submission-guide
- Data Deletion Callback — https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback/
- Business Verification (Help Center) — https://www.facebook.com/business/help/2058515294227817
- Jan 2026 WhatsApp general-purpose-AI-chatbot ban (announcement) — https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform/

> Third-party BSP docs (360dialog, Twilio, Infobip, Wati) are useful cross-checks for the *process*, but the developers.facebook.com pages and the Meta Business Help Center are authoritative for permission names and requirements.
