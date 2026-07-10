# Privacy Policy

    Document:      Privacy Policy
    Version:       0.1.0-draft
    Status:        TEMPLATE — NOT YET IN EFFECT
    Effective:     {{EFFECTIVE_DATE}}
    Governing law: {{GOVERNING_LAW}} (Georgian Law on Personal Data Protection; GDPR where applicable)
    Applies to:    {{SERVICE_NAME}} (chaty), operated at {{SERVICE_URL}} (chaty.ge)

> **IMPORTANT — LAWYER REVIEW REQUIRED BEFORE USE.**
> This is an engineering-drafted template, not legal advice. A qualified
> data-protection lawyer (Georgian Law on Personal Data Protection No. 3144/2023;
> GDPR for EU-facing processing) must review and complete it before publication.
> Several items below are **flagged for verification** because they depend on facts
> only you can confirm — chiefly the Model-Provider data terms actually in force on
> your account, the transfer mechanism, and whether an EU Article 27 representative is
> required. See `README.md`.

---

## 1. Who we are and the scope of this Policy

**{{LEGAL_ENTITY_NAME}}** ({{LEGAL_ENTITY_FORM}}, reg. no. {{REGISTRATION_NUMBER}}), of
{{REGISTERED_ADDRESS}}, {{JURISDICTION}} ("**{{SERVICE_NAME}}**", "we", "us") operates the
chaty AI customer-support and sales platform at {{SERVICE_URL}}.

We wear **two hats**, and this Policy covers both:

1. **As a controller** — for personal data of our **account holders** (the businesses and
   individuals who sign up to use chaty, and their staff users). This Policy governs that
   processing.
2. **As a processor** — for personal data of our account holders' **End Customers** (the people
   who chat with a business's AI Agent). For that data, **the business (our Client) is the
   controller and we act on its instructions**. Our obligations are set out in the
   [Data Processing Addendum](./dpa.md); End Customers should direct privacy requests to the
   business they were interacting with. Sections 3–5 below describe this processing for
   transparency, but the Client's own privacy notice governs the lawful basis and purposes.

Contact for privacy matters: **{{PRIVACY_CONTACT_EMAIL}}** (or {{DPO_CONTACT}} where a Data
Protection Officer / privacy officer is appointed).
*[Flag: appointment of a personal-data-protection officer may be mandatory under the Georgian law
for certain processing volumes/sectors — confirm. If you target the EU/EEA, an Article 27 EU
representative and/or a Georgian "special representative" may be required — confirm; see README.]*

## 2. Data we process about account holders (we are controller)

| Category | Examples | Purpose | Legal basis (indicative) |
|---|---|---|---|
| Identity & account | name, business name, email, hashed password | create and secure the account, authenticate | contract performance |
| Configuration | tone/persona, business facts, allowed domains, settings | provide the Service | contract performance |
| Billing | pack purchases, credit ledger, invoices, tax data (card data is handled by the payment processor, not stored by us) | process payments, accounting, tax | contract; legal obligation (accounting/tax) |
| Usage & technical | logs, IP address, device/browser data, rate-limit counters, LLM usage/cost records | security, abuse prevention, billing accuracy, product analytics | legitimate interests; contract |
| Support | messages you send us, impersonation-session audit records | provide support | legitimate interests; contract |

## 3. End-Customer data we process on our Clients' behalf (we are processor)

When a Client deploys its Agent, we process, **on that Client's documented instructions**, the
personal data its End Customers provide or generate, which may include:

- **Conversations and messages** — the content of chats with the Agent, including anything an End
  Customer types.
- **Contact information** — email address and/or phone number captured for hand-off or ordering.
- **Order data (PII)** — customer name, phone, email, delivery address, and free-text order
  comments where the ordering feature is used.
- **Identifiers and derived data** — a pseudonymous anonymous ID for the widget session, and a
  short rolling "memory summary" of a returning End Customer (per-Client toggle).

We do **not** decide the purposes of this processing; the Client does. The
[DPA](./dpa.md) governs it. Categories, purposes, and retention are summarised in DPA Annex I.

## 4. Why we process personal data (purposes)

- To provide, operate, secure, and support the Service and the Agent.
- To meter and bill credit consumption and prevent abuse and runaway cost.
- To send service and transactional communications (e.g. low-credit alerts, hand-off
  notifications, security notices).
- To comply with legal obligations (accounting, tax, lawful requests) and to establish, exercise,
  or defend legal claims.
- To improve reliability and quality of the Service (aggregated/operational analytics). **We do
  not use End-Customer personal data, or Client content, to train AI models**, and we contract
  with Model Providers for no-training terms (Section 6).

## 5. AI processing and automated replies

The Agent generates replies automatically using an AI Model Provider. To do so, the relevant
conversation context and retrieved Knowledge-Base snippets are transmitted to the Model Provider
for the sole purpose of producing that reply. We apply data-minimisation measures, including
masking of email addresses and phone numbers before transmission except where the End Customer's
order flow genuinely requires them. The Agent's replies are informational and may be inaccurate;
an End Customer can always request a human. See [ai-disclosure.md](./ai-disclosure.md) and
Section 4 of the [Terms of Service](./terms-of-service.md).

## 6. Subprocessors and third parties

We use the vetted subprocessors below to run the Service. We require each to provide appropriate
safeguards, and — where they process End-Customer personal data on our behalf — a data-processing
agreement and appropriate transfer safeguards. The authoritative, versioned list for
End-Customer data is **DPA Annex III**; this table is the human-readable overview.

| Subprocessor | Role | Data involved | Location | Safeguard notes |
|---|---|---|---|---|
| {{MODEL_PROVIDER}} (e.g. OpenAI, via our self-hosted LiteLLM gateway) | AI model inference & embeddings | conversation context, retrieved snippets (emails/phones masked except in order flow) | {{MODEL_PROVIDER_REGION}} (e.g. USA/EU) | **No-training** on API data; **zero-data-retention / limited-retention** API terms. *[Flag: ZDR is not automatic on OpenAI — it must be enabled by the provider's account team, and default API retention is up to 30 days for abuse monitoring; a provider may also be subject to a court preservation order overriding ZDR. Confirm the exact terms in force and reflect them accurately. See README.]* |
| {{PAYMENT_PROCESSOR}} (e.g. Stripe / Paddle) | Payments, invoicing, tax | Client billing data, card data (held by the processor, not us) | {{PAYMENT_PROCESSOR_REGION}} | Processes Client (not End-Customer) data. If a merchant-of-record (Paddle/Lemon Squeezy) is used, it is the seller of record for tax. *[Flag: processor choice is undecided per SPEC §17.4.]* |
| {{HOSTING_PROVIDER}} (container host + managed Postgres) | Hosting, database, backups (PITR) | all Service data at rest | {{HOSTING_REGION}} | Encryption at rest; access controls; backups. |
| Cloudflare | Bot mitigation (Turnstile), CDN/edge, object storage (R2) for widget image uploads | IP address, challenge tokens, uploaded images (EXIF stripped) | global edge; {{R2_REGION}} | Turnstile protects token minting; R2 stores widget image uploads. |
| {{EMAIL_PROVIDER}} (e.g. Resend / Postmark) | Transactional email | recipient email; hand-off notifications may contain End-Customer contact details | {{EMAIL_PROVIDER_REGION}} | Used for alerts/hand-off/value emails. *[Flag: provider undecided per SPEC §17.4.]* |
| LLM observability (Langfuse) | Tracing/debugging of prompts & replies | conversation traces linked to tenant/conversation | self-hosted by us (default) | Self-hosted in our infrastructure; traces are deleted when the linked conversation/End Customer is erased. *[Flag: if a hosted Langfuse tier is used, list it as an external subprocessor.]* |
| Messaging channels — Telegram; Meta (WhatsApp/Messenger/Instagram) | Message delivery on connected channels | messages and contact data on that channel | {{CHANNEL_REGION}} | **Phase 3.** The Client connects its own channel accounts; the channel provider is an independent controller under its own terms. Not active at launch. |

We maintain an up-to-date subprocessor list and, per the DPA, give Clients advance notice of
changes with a right to object.

## 7. Retention

- **End-Customer conversations and messages** are retained for a **configurable period set by
  each Client, defaulting to 365 days**, after which a scheduled job **hard-deletes** them.
- **Orders** may be retained by the Client for accounting/fulfilment; a "scrub PII" action empties
  name, phone, email, address, and free-text comment while keeping non-personal totals. End-user
  erasure scrubs the person's orders first, then deletes their conversations, messages,
  hand-offs, and memory summary, and deletes the linked observability traces.
- **Account and billing records** are retained for the life of the account and thereafter as
  required by tax and accounting law in {{JURISDICTION}} (typically several years — {{TAX_RETENTION_YEARS}}).
  *[Flag: confirm the statutory retention period under Georgian accounting/tax law.]*
- **Backups** are retained on a rolling basis (point-in-time recovery window {{PITR_WINDOW}}); data
  deleted from the live system ages out of backups within this window.

## 8. Your rights

Depending on the applicable law (Georgian Law on Personal Data Protection; GDPR where it applies),
individuals have rights to: access; rectification; erasure ("right to be forgotten"); restriction;
objection; data portability; to withdraw consent; not to be subject to solely automated decisions
producing legal or similarly significant effects; and to lodge a complaint with a supervisory
authority.

**How to exercise them:**
- **Account holders** — contact {{PRIVACY_CONTACT_EMAIL}}. We provide self-service export and
  account-deletion where available.
- **End Customers** — please contact the **business you were chatting with** (the controller). If
  you contact us, we will refer or forward your request to that business and assist it as its
  processor. Our Clients can fulfil access/erasure through the admin **export and hard-delete**
  path (`DELETE` end-user erasure), which we provide precisely so a data subject's request can be
  honoured end to end.

We respond within the timeframe required by applicable law. We may need to verify identity.

## 9. International transfers

We operate from {{JURISDICTION}} (Georgia). Some subprocessors (Section 6) are located outside
Georgia and outside the EEA, including in the United States. Where personal data is transferred
across borders, we rely on an appropriate transfer mechanism, which may include: transfers to
countries recognised as providing adequate protection; the **EU Standard Contractual Clauses**
and/or the equivalent safeguards required by the Georgian law; and supplementary technical
measures (encryption in transit and at rest, data minimisation/masking, and no-training / limited
-retention model terms). *[Flag: Georgia's adequacy status vis-à-vis the EU, and the specific
transfer mechanism for each US subprocessor, must be confirmed by counsel and named here. Note the
Georgian-law rule requiring a special representative in Georgia for certain out-of-country
processing. See README.]*

## 10. Cookies and local storage

We use only what is necessary to run the Service; we do **not** use advertising or cross-site
tracking cookies.

| Item | Type | Purpose | Where |
|---|---|---|---|
| Widget anonymous token | browser **localStorage** (not a cookie) | keep a pseudonymous session so a returning End Customer's chat continues; signed, server-minted | End-Customer browser, on the Client's widget |
| Admin session | first-party session cookie | authenticate a logged-in account holder | admin dashboard |
| Cloudflare Turnstile | token / challenge | verify a human before minting a widget token; bot mitigation | widget |

Because the widget token is strictly necessary to provide the chat the End Customer asked for and
is stored in localStorage rather than as a cookie, no additional consent banner is generally
required for it; each Client remains responsible for any cookie/consent notice on **its own
website** where the widget is embedded. *[Flag: confirm ePrivacy/cookie-consent treatment for the
widget in target markets.]*

## 11. Security

We apply technical and organisational measures appropriate to the risk, including strict
per-tenant isolation (database row-level security), encryption of sensitive credentials with
AES-256-GCM, TLS in transit, encryption at rest, least-privilege access, audited support
impersonation, backups with point-in-time recovery, and continuous cross-tenant isolation
testing. Full measures for End-Customer data are in **DPA Annex II**. No system is perfectly
secure; we maintain a breach-response process and will notify as required by law.

## 12. Children

The Service is not directed to children. Clients must not configure the Agent for audiences under
the age of digital consent in the applicable jurisdiction without an appropriate lawful basis, and
must not collect children's personal data through it unlawfully.

## 13. Changes to this Policy

We may update this Policy; we will post the new version with a new version number and effective
date and, for material changes, provide notice. Continued use after the effective date
constitutes acceptance where permitted by law.

## 14. Contact and complaints

- **Privacy contact:** {{PRIVACY_CONTACT_EMAIL}} — {{LEGAL_ENTITY_NAME}}, {{REGISTERED_ADDRESS}}.
- **Supervisory authority (Georgia):** the Personal Data Protection Service of Georgia
  ({{GEORGIAN_DPA_CONTACT}}). If GDPR applies to you, you may also complain to your EU/EEA
  supervisory authority.

---

*End of Privacy Policy (template v0.1.0-draft). Not legal advice. Lawyer review required.*
