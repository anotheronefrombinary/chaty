# chaty — Legal & Compliance Templates

    Status:  TEMPLATES — NOT YET IN EFFECT · v0.1.0-draft (2026-07-10)
    Owner:   founder + a qualified lawyer (see checklist)
    Scope:   docs/legal/** — versioned in the repo per SPEC §14.6

> **These are engineering-drafted templates, not legal advice.** They exist so a qualified
> lawyer has a specific, product-accurate starting point rather than a blank page. **None of
> these documents may be published, shown at sign-up, or relied upon until a lawyer admitted
> in the operating jurisdiction (Georgia) — and familiar with GDPR/EU consumer and AI law for
> the EU-adjacent customer base — has reviewed them, completed every `{{PLACEHOLDER}}`, and
> confirmed the flagged items below.** Every document carries a version header and a
> "LAWYER REVIEW REQUIRED" banner; keep both.

---

## 1. The documents

| File | What it is | Primary SPEC basis |
|---|---|---|
| [terms-of-service.md](./terms-of-service.md) | Client contract: the AI **liability guardrail** (Air Canada mitigation), acceptable use, **prepaid-credit terms** (non-refundable except as stated, **12-month expiry**, consumption-based recognition), service-availability / third-party disclaimer, termination. | §13, §5, §17.2, §14.3 |
| [privacy-policy.md](./privacy-policy.md) | What data is collected (End-Customer conversations, contact info, order PII), purposes, **subprocessor list**, **retention** (configurable, default 365d), data-subject rights + export/hard-delete path, cookies/localStorage, international transfers. | §14.6, §17.2 |
| [dpa.md](./dpa.md) | GDPR **Article 28** Data Processing Addendum: chaty = **processor**, Client = **controller** for End-Customer data. Processing scope, subprocessors, **security measures** (RLS isolation, AES-256-GCM credential encryption, TLS), breach notification, deletion/return, audit, transfers. | §14.6, §3, §17.2 |
| [credit-refund-policy.md](./credit-refund-policy.md) | When credits are / are not refundable; the 12-month expiry; consumer-withdrawal carve-out; how to request. | §5, §17.2 |
| [ai-disclosure.md](./ai-disclosure.md) | The default widget disclosure line (EN/KA/RU) + the **EU AI Act Article 50** transparency rationale and Client guidance. | §14.3, §13, §16 |
| README.md | This index: the acceptance mechanism, the placeholder glossary, and the lawyer checklist. | §14.6 |

**Reading order for a reviewing lawyer:** ToS → Privacy Policy → DPA → Credit & Refund Policy →
AI Disclosure. The ToS incorporates the other four by reference.

## 2. Versioning

- Each document has a `Version:` header using semantic-ish numbering (`MAJOR.MINOR.PATCH-stage`).
  Start at `0.1.0-draft`; the first lawyer-approved, publishable set becomes `1.0.0`.
- **A material change bumps the version and the effective date**, and should be recorded in a short
  changelog entry (add a `CHANGELOG` section here when the first real edits land).
- The version string is what the acceptance mechanism (below) stores, so **never edit a published
  version's text in place** — cut a new version instead. This is the whole point of "versioned in
  the repo" (SPEC §14.6): the exact text a Client accepted must be reconstructable from the repo
  history by version.

## 3. Acceptance mechanism (SPEC §14.6 — "acceptance timestamp on tenants")

SPEC §14.6 requires the ToS/Privacy/DPA to be "versioned in the repo with an acceptance timestamp on
`tenants`." Concretely, the intended mechanism is:

1. **At sign-up** (and on any subsequent version bump), the Client is shown the current documents and
   must actively accept them (checkbox / "I agree" — not pre-ticked).
2. The app records **which version of each document was accepted, and when** (and, ideally, the
   acceptor's identity and IP for evidentiary value).
3. On a **version bump**, the app detects that the stored accepted-version is older than the current
   version and **re-prompts for acceptance** before continued privileged use, per ToS §14.1.
4. The stored version + the repo (Section 2) together let you prove the **exact text** a given Client
   agreed to at a given time.

**Recommended data shape** (for the schema owner — *this document does not create it; `packages/db`
owns the schema*). Either of:

- *Minimal (matches "timestamp on tenants" literally):* add to `tenants` columns such as
  `tos_version text`, `tos_accepted_at timestamptz`, `privacy_version`, `privacy_accepted_at`,
  `dpa_version`, `dpa_accepted_at`. Simple, but keeps only the latest acceptance.
- *Preferred (full history):* a dedicated append-only table, e.g.
  `legal_acceptances(tenant_id, user_id, document, version, accepted_at, ip)`, one row per
  acceptance event. This preserves the audit trail across re-acceptances and multiple documents and
  is the stronger evidentiary design.

**DPA acceptance:** because the Client is the *controller*, the DPA should be accepted as part of
the same sign-up acceptance (it is incorporated by the ToS), so a signed DPA exists for every Client
processing End-Customer data — no separate paper signature needed for self-serve.

> Note: acceptance UI and schema are **code** owned by `apps/web` and `packages/db`. This legal
> folder only defines the documents and their versions; wiring the acceptance flow is a separate
> task for those owners.

## 4. Placeholder glossary — what a human must fill in

Every `{{PLACEHOLDER}}` must be resolved before publication. Grouped by who decides:

**Legal entity & contact (founder + lawyer):**
- `{{LEGAL_ENTITY_NAME}}`, `{{LEGAL_ENTITY_FORM}}` (e.g. LLC / Individual Entrepreneur),
  `{{REGISTRATION_NUMBER}}`, `{{REGISTERED_ADDRESS}}`, `{{JURISDICTION}}` (Georgia).
- `{{CONTACT_EMAIL}}`, `{{SUPPORT_EMAIL}}`, `{{BILLING_CONTACT_EMAIL}}`, `{{PRIVACY_CONTACT_EMAIL}}`,
  `{{DPO_CONTACT}}` (if a privacy officer is appointed).
- `{{SERVICE_NAME}}` (chaty), `{{SERVICE_URL}}` (https://chaty.ge), `{{EFFECTIVE_DATE}}`.

**Governing law & disputes (lawyer):**
- `{{GOVERNING_LAW}}`, `{{DISPUTE_FORUM}}`, `{{GEORGIAN_DPA_CONTACT}}` (Personal Data Protection
  Service of Georgia), EU Article 27 representative details if required.

**Commercial numbers (founder, confirmed by lawyer):**
- `{{LIABILITY_CAP_PERIOD}}`, `{{LIABILITY_CAP_FLOOR}}` (ToS §11.2), `{{REFUND_REQUEST_WINDOW}}`,
  `{{REFUND_RESPONSE_DAYS}}`, `{{SUBPROCESSOR_NOTICE_DAYS}}`, `{{BREACH_NOTICE_HOURS}}`,
  `{{AUDIT_NOTICE_DAYS}}`, `{{TAX_RETENTION_YEARS}}`, `{{PITR_WINDOW}}`.

**Vendors / subprocessors (founder — some undecided per SPEC §17.4):**
- `{{MODEL_PROVIDER}}` + `{{MODEL_PROVIDER_REGION}}` (currently OpenAI/gpt-4o-mini via LiteLLM),
  `{{PAYMENT_PROCESSOR}}` + region (Stripe vs Paddle/Lemon Squeezy — **undecided**),
  `{{HOSTING_PROVIDER}}` + `{{HOSTING_REGION}}`, `{{R2_REGION}}`, `{{EMAIL_PROVIDER}}` + region
  (**undecided**), `{{CHANNEL_REGION}}`.

## 5. Lawyer checklist — the items engineering could not decide

These are **flagged inside the documents** and need qualified legal judgment:

1. **General.** Confirm all templates are fit for the Georgia-based, EU-adjacent B2B model; complete
   every placeholder; confirm each document may go live.
2. **Liability (ToS §11).** Set and validate the **liability cap** amount/period; confirm the cap and
   disclaimers are enforceable and that mandatory-law carve-outs are correct.
3. **Governing law / forum (ToS §14.2).** Confirm Georgian governing law + forum, and whether EU
   consumer clients force a mandatory EU forum or consumer-law carve-out.
4. **Consumer withdrawal / expiry (Credit & Refund §3, §5.5).** Confirm whether the **12-month credit
   expiry** and **non-refundable** rule survive against consumers, and design the checkout
   consent/waiver flow for immediately-supplied digital services.
5. **EU AI Act Article 50 (AI Disclosure).** Confirm chaty's **provider** classification and the
   Client's possible **deployer** duties; confirm the default disclosure satisfies the
   "perceivable in the interaction" standard. **Note the 2 August 2026 applicability date — this is a
   launch-blocking compliance item, not a later polish.**
6. **Model-Provider data terms (Privacy §6, DPA §4.4).** Confirm the **exact** OpenAI/model terms in
   force: zero-data-retention is **not** automatic (must be enabled by the provider's account team;
   default API retention is up to 30 days for abuse monitoring; a provider may be subject to a court
   preservation order that overrides ZDR). State only what is contractually true.
7. **International transfers (Privacy §9, DPA §8, Annex IV).** Confirm Georgia's EU-adequacy status,
   select the correct **SCC module(s)** and complete Annex IV, confirm Georgian cross-border rules,
   and confirm whether a **special representative in Georgia** and/or an **EU Art. 27 representative**
   is required.
8. **Georgian law specifics.** Confirm obligations under the Law on Personal Data Protection
   (No. 3144/2023): whether a **personal-data-protection officer** must be appointed, DPIA triggers,
   breach-notification timing, and the supervisory-authority contact.
9. **Cookies/ePrivacy (Privacy §10).** Confirm the localStorage widget-token treatment and any
   consent-banner obligation in target markets.
10. **Subprocessor list accuracy (Privacy §6, DPA Annex III).** Keep the list current; each new
    subprocessor needs a DPA and transfer safeguard before it touches End-Customer data.

## 6. Sources used for the verified legal facts in these templates

- EU AI Act Article 50 — transparency obligations, "perceivable in the interaction", 2 Aug 2026
  applicability, penalties: <https://artificialintelligenceact.eu/article/50/> ·
  <https://artificialintelligenceact.eu/transparency-rules-article-50/>
- GDPR Article 28 — mandatory processor-contract clauses (a)–(h) and processing details:
  <https://gdpr-info.eu/art-28-gdpr/> · <https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/contracts-and-liabilities-between-controllers-and-processors-multi/what-needs-to-be-included-in-the-contract/>
- Georgian Law on Personal Data Protection (No. 3144/2023), effective 1 March 2024:
  <https://www.dlapiperdataprotection.com/?t=law&c=GE> · <https://matsne.gov.ge/en/document/view/1561437>
- OpenAI API data controls — ZDR is not self-serve, default 30-day retention, no-training default,
  court-preservation caveat: <https://developers.openai.com/api/docs/guides/your-data> ·
  <https://openai.com/enterprise-privacy/>
- EU Standard Contractual Clauses (Commission Implementing Decision (EU) 2021/914) — referenced in
  the DPA transfer clause.

*Facts were verified via web search on 2026-07-10; laws and provider terms change — re-verify at
review time.*

---

*Index for the chaty legal templates. All documents are drafts requiring qualified legal review
before use. Not legal advice.*
