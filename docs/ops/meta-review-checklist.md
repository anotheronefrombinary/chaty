# Meta Onboarding & App-Review — Actionable Checklist

Companion to [`meta-review.md`](./meta-review.md). Tick in order; the two tracks run in parallel. **Track A must start before Phase 3 — it's the long pole.**
Verified against Meta docs 2026-07-10; re-check the source URLs in the runbook before acting.

## Gate zero — policy eligibility (do first, §1)
- [ ] Confirm chaty is positioned as **merchant-scoped customer-service / order-management AI**, NOT a general-purpose assistant (Jan 15 2026 WhatsApp ban). → **founder + legal flag**
- [ ] Ensure no "ask me anything" / open-domain mode ships on WhatsApp; groundedness (§4/§16) documented as the compliance evidence.

## Prerequisites (week 0–1, §2)
- [ ] Registered Georgian legal entity in place (ინდ. მეწარმე / შპს). → **founder flag**
- [ ] Meta Business Portfolio created; legal name + registered address entered **exactly** as on official docs.
- [ ] Meta Developer app of type **Business** created; linked to the Portfolio.
- [ ] `chaty.ge` domain verified in Business Settings → Brand Safety → Domains.
- [ ] `you@chaty.ge` business email ready for the verification code.
- [ ] Privacy Policy URL live on chaty.ge (explains data processing + deletion). → **legal**
- [ ] Terms of Service URL live. → **legal**
- [ ] Data Deletion **Callback URL** (preferred) or **Instructions URL** live. → **legal + code**
- [ ] All three URLs pasted into App Dashboard → Settings → Basic; return 200 publicly.

## TRACK A — Business Verification (START NOW, §4)
- [ ] Business Portfolio details match the document to be uploaded (name + address on the **same** page).
- [ ] Registration extract obtained — **in English, or with certified translation** (Georgian not a supported language). → **founder flag**
- [ ] Security Center → Start Verification → submit document + identity code.
- [ ] Respond to any Meta follow-up request within 1–2 days.
- [ ] **Business Verification APPROVED** ✅ (gate for Advanced Access).

## Decisions before building adapters (by ~week 11, §5.3/§7)
- [ ] Instagram flow chosen: **Instagram-Login** (recommended) vs Facebook-Login-linked. → **integrator flag**
- [ ] WhatsApp v1 model chosen: manual own-number (SPEC default) vs early Embedded Signup.
- [ ] Merchant onboarding/ToS states WhatsApp per-conversation fees bill to the merchant's WABA. → **founder flag**

## Code prerequisites the review checks (code process, not this doc)
- [ ] Webhook signature verification (`X-Hub-Signature-256`) live (SPEC §17.7).
- [ ] Data Deletion Callback endpoint implemented.
- [ ] Instagram `message_deletions` webhook handled (delete stored copy).
- [ ] Human-agent escalation path demoable (`request_human_handoff`, §4).

## TRACK B — App Review, per channel (Phase 3, week 12+, §5)
Build/demo under **Standard Access (Dev mode)** on chaty's OWN test assets; submit for **Advanced Access**.

### WhatsApp (week 12)
- [ ] Test number connected; ≥1 real send + receive done (API call logged).
- [ ] Screencast recorded: inbound WhatsApp msg → webhook → grounded reply delivered.
- [ ] Submit Advanced Access: `whatsapp_business_messaging`, `whatsapp_business_management`, `business_management`.
- [ ] Test number registered + display-name review started.

### Messenger (week 13)
- [ ] Test Page connected via Facebook Login for Business; ≥1 real send + receive.
- [ ] Screencast: OAuth consent → inbound Messenger msg → webhook → reply.
- [ ] Submit Advanced Access: `pages_messaging`, `pages_show_list`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`.

### Instagram DM (week 13)
- [ ] Test IG professional account connected (chosen flow); ≥1 real send + receive.
- [ ] Screencast: consent → inbound DM → webhook → reply → handoff.
- [ ] Submit Advanced Access: `instagram_business_basic`, `instagram_business_manage_messages` (Instagram-Login flow) — or `instagram_basic`, `instagram_manage_messages`, `pages_manage_metadata`, `pages_show_list` (FB-Login flow).

### Submission hygiene (all)
- [ ] Only requested permissions actually used (no extras).
- [ ] Each screencast shows ONE permission's full journey, readable, with URLs/handles on screen.
- [ ] ≥1 successful API call per requested permission before submission.

## Rejection buffer (weeks 14–16, §9) — assume ≥1 cycle
- [ ] Read exact rejection reason; fix only the cited gap; re-record; resubmit.
- [ ] Business Verification confirmed still approved.

## Go-live (weeks 15–17)
- [ ] All permissions at Advanced Access approved.
- [ ] App flipped to **Live** mode.
- [ ] First pilot merchant number/Page/IG onboarded.

## Later — scale (post-launch, §7)
- [ ] Tech Provider approval + Embedded Signup built.
- [ ] `whatsapp_business_management` Advanced Access + Access Verification done → onboarding cap 10→200 / 7-day.
- [ ] Message templates built if/when outbound features ship (§6, 24h window).
