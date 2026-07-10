# Data Processing Addendum (DPA)

    Document:      Data Processing Addendum
    Version:       0.1.0-draft
    Status:        TEMPLATE — NOT YET IN EFFECT
    Effective:     on acceptance, together with the Terms of Service
    Framework:     GDPR Article 28; Georgian Law on Personal Data Protection No. 3144/2023
    Roles:         Client = controller · {{SERVICE_NAME}} (chaty) = processor

> **IMPORTANT — LAWYER REVIEW REQUIRED BEFORE USE.**
> This template mirrors the mandatory contents of GDPR Article 28(3)(a)–(h) and the
> processing-detail requirements, and it must be aligned with the Georgian Law on
> Personal Data Protection. It is not legal advice. A qualified data-protection lawyer
> must review it, complete the Annexes and every `{{PLACEHOLDER}}`, and confirm the
> transfer mechanism (Standard Contractual Clauses / Georgian equivalents) before it is
> offered to Clients. See `README.md`.

---

## 1. Parties, purpose, and precedence

This Data Processing Addendum ("**DPA**") forms part of, and is governed by, the
[Terms of Service](./terms-of-service.md) (the "**Agreement**") between the Client ("**Controller**")
and **{{LEGAL_ENTITY_NAME}}** ("**{{SERVICE_NAME}}**", "**Processor**"). It applies where and to the
extent {{SERVICE_NAME}} processes **Controller Personal Data** (personal data of the Controller's
End Customers) on the Controller's behalf in providing the Service.

If there is a conflict on data-protection matters, this DPA prevails over the rest of the
Agreement. Terms not defined here have the meaning given in the Agreement or in Data Protection
Law.

**"Data Protection Law"** means the Georgian Law on Personal Data Protection (No. 3144/2023) and,
where applicable to the processing, Regulation (EU) 2016/679 ("**GDPR**") and its implementing
laws, and any other applicable data-protection or privacy law. **"Personal Data", "processing",
"controller", "processor", "data subject", "personal data breach", "supervisory authority"** have
the meanings in the GDPR (and their equivalents under the Georgian law).

## 2. Roles and scope of processing

2.1. As between the parties, the **Controller determines the purposes and means** of processing
Controller Personal Data, and **{{SERVICE_NAME}} is the Processor** acting on the Controller's
documented instructions. {{SERVICE_NAME}} is a controller only for the account/administrative data
described in its [Privacy Policy](./privacy-policy.md), which is outside this DPA.

2.2. The subject-matter, duration, nature and purpose of the processing, the types of Personal
Data, and the categories of data subjects are set out in **Annex I**. The Agreement, the Service
configuration, and the Controller's use of the Service constitute the Controller's **documented
instructions**. The Controller may issue further reasonable written instructions consistent with
the Agreement.

2.3. The Controller warrants that it has a lawful basis for the processing, that it has provided
all required notices to and (where needed) obtained consents from its End Customers, and that its
instructions comply with Data Protection Law.

## 3. Processor obligations (GDPR Article 28(3))

{{SERVICE_NAME}} shall:

**(a) Documented instructions.** Process Controller Personal Data only on the Controller's
documented instructions, including regarding international transfers, unless required to do
otherwise by applicable law; in that case, {{SERVICE_NAME}} will inform the Controller of that legal
requirement before processing, unless the law prohibits it on important grounds of public interest.

**(b) Confidentiality.** Ensure that persons authorised to process the Controller Personal Data
are bound by an appropriate obligation of confidentiality and process it only as instructed.

**(c) Security.** Implement the technical and organisational measures required by Article 32 GDPR
(and the equivalent Georgian-law measures), as described in **Annex II**, appropriate to the risk.

**(d) Subprocessors.** Engage subprocessors only under Section 4.

**(e) Assist with data-subject rights.** Taking into account the nature of the processing, assist
the Controller by appropriate technical and organisational measures, insofar as possible, to
fulfil the Controller's obligation to respond to data-subject requests (access, rectification,
erasure, restriction, portability, objection). The Service provides self-service **export** and
**hard-delete/erasure** tooling for this purpose; if {{SERVICE_NAME}} receives a request directly
from a data subject, it will not respond substantively (except to acknowledge and redirect) and
will forward it to the Controller without undue delay.

**(f) Assist with breach, DPIA, and consultation.** Assist the Controller in ensuring compliance
with its obligations under Articles 32–36 GDPR, taking into account the nature of processing and
the information available to {{SERVICE_NAME}}, including: personal-data-breach notification
(Articles 33–34), data protection impact assessments (Article 35), and prior consultation with the
supervisory authority (Article 36). Breach handling is detailed in Section 5.

**(g) Deletion or return on termination.** At the Controller's choice, delete or return all
Controller Personal Data after the end of the provision of Services, and delete existing copies
unless applicable law requires storage. Section 6 details this, including retention and the
backup-expiry window.

**(h) Audit and information; unlawful instructions.** Make available to the Controller all
information reasonably necessary to demonstrate compliance with Article 28, and allow for and
contribute to audits and inspections conducted by the Controller or its mandated auditor, subject
to Section 7. {{SERVICE_NAME}} will **immediately inform the Controller** if, in its opinion, an
instruction infringes Data Protection Law.

## 4. Subprocessors

4.1. The Controller grants **general authorisation** for {{SERVICE_NAME}} to engage the
subprocessors listed in **Annex III** to process Controller Personal Data, and to engage new or
replacement subprocessors subject to this Section.

4.2. {{SERVICE_NAME}} will impose on each subprocessor, by written contract, data-protection
obligations no less protective than those in this DPA (including Article 32 security and the
relevant Article 28(3) terms), and remains **fully liable** to the Controller for a subprocessor's
performance.

4.3. {{SERVICE_NAME}} will give the Controller **at least {{SUBPROCESSOR_NOTICE_DAYS}} (default: 30)
days' advance notice** of the addition or replacement of a subprocessor. The Controller may object
on reasonable data-protection grounds within the notice period; the parties will work in good
faith to resolve it, and if unresolved the Controller may terminate the affected Service.

4.4. AI **Model Providers** are subprocessors. {{SERVICE_NAME}} contracts for **no-training** on
Controller Personal Data and for **zero-data-retention or limited-retention** API terms, and applies
masking of direct identifiers before transmission except where the order flow requires them.
*[Flag: reflect the exact Model-Provider terms actually in force — see Privacy Policy §6 flag and
README.]*

## 5. Personal-data breach

5.1. {{SERVICE_NAME}} will notify the Controller **without undue delay** after becoming aware of a
personal-data breach affecting Controller Personal Data, and in any event within
**{{BREACH_NOTICE_HOURS}} (default: 48) hours** of confirming it, to enable the Controller to meet
its own 72-hour notification obligation to the supervisory authority.

5.2. The notification will describe, to the extent known: the nature of the breach and the
categories and approximate number of data subjects and records affected; the likely consequences;
the measures taken or proposed to address it and to mitigate harm; and a contact point. Where the
information is not all available at once, it may be provided in phases without undue further delay.

5.3. {{SERVICE_NAME}} will reasonably cooperate with, and support, the Controller's own
breach-notification and remediation obligations. {{SERVICE_NAME}} will not notify a supervisory
authority or data subjects on the Controller's behalf unless legally required or instructed by the
Controller.

## 6. Deletion and return on termination

6.1. On expiry or termination of the Agreement, or on the Controller's earlier written request,
{{SERVICE_NAME}} will, at the Controller's choice, delete or return the Controller Personal Data and
delete existing copies, unless retention is required by applicable law.

6.2. In the ordinary course, the Service also deletes data continuously: conversations and messages
are hard-deleted after the Controller's configured retention period (**default 365 days**); order
PII can be scrubbed on demand; and an End-Customer erasure removes that person's conversations,
messages, hand-offs, memory summary, and linked observability traces (scrubbing their orders'
PII first while retaining non-personal totals for the Controller's accounting).

6.3. Data deleted from live systems ages out of encrypted backups within the point-in-time-recovery
window ({{PITR_WINDOW}}); during that window it is not restored except for disaster recovery and
remains subject to this DPA.

## 7. Audit

7.1. {{SERVICE_NAME}} will make available information reasonably necessary to demonstrate compliance
with this DPA, including relevant certifications, summaries of security measures, and — where
available — third-party audit reports.

7.2. Where that is insufficient to demonstrate compliance, the Controller (or an independent
auditor it mandates, bound by confidentiality and not a competitor of {{SERVICE_NAME}}) may conduct
an audit: on reasonable prior written notice ({{AUDIT_NOTICE_DAYS}}, default: 30 days), no more than
once per 12 months (unless required by a supervisory authority or following a breach), during
business hours, without unreasonably disrupting {{SERVICE_NAME}}'s operations, and in a manner that
does not grant access to other customers' data or compromise multi-tenant security.

## 8. International transfers

8.1. {{SERVICE_NAME}} and its subprocessors may process Controller Personal Data in locations
outside {{JURISDICTION}} and outside the EEA, including the United States (Annex III).

8.2. For any transfer that requires a safeguard, the parties rely on an appropriate transfer
mechanism, which may include the **EU Standard Contractual Clauses** (Commission Implementing
Decision (EU) 2021/914) and/or the equivalent safeguards required by the Georgian law, together
with supplementary measures (encryption, minimisation/masking, no-training/limited-retention model
terms). Where the EU SCCs apply, they are incorporated by reference; the Controller is the "data
exporter" and {{SERVICE_NAME}} the "data importer", with module and options completed in **Annex IV**.
*[Flag: confirm which module(s) apply and complete Annex IV; confirm Georgian cross-border transfer
requirements and any special-representative obligation. See README.]*

## 9. Liability, term, and governing law

9.1. Each party's liability under this DPA is subject to the limitations and exclusions in the
Agreement, except where Data Protection Law does not permit such limitation (including a data
subject's statutory rights and any liability that cannot be limited by contract).

9.2. This DPA takes effect on acceptance of the Agreement and continues while {{SERVICE_NAME}}
processes Controller Personal Data. Sections that by nature survive (including 6, 7, and 9) survive
termination.

9.3. This DPA is governed by the law governing the Agreement, except where Data Protection Law
requires the application of another law; the SCCs (where incorporated) are governed by the law
they specify.

---

## Annex I — Details of processing

- **Roles:** Controller = the Client; Processor = {{SERVICE_NAME}}.
- **Subject-matter:** provision of the chaty AI customer-support and sales Service, including AI
  reply generation, retrieval over the Controller's Knowledge Base, hand-off, and (where enabled)
  order capture.
- **Duration:** for the term of the Agreement, plus the retention/backup-expiry windows in Section 6.
- **Nature and purpose:** collection, storage, retrieval, transmission to Model Providers for reply
  generation, display to the Controller's staff, deletion/erasure, and related operations, for the
  purpose of answering and serving the Controller's End Customers.
- **Categories of data subjects:** the Controller's End Customers (website/widget visitors,
  messaging-channel contacts) and, where captured, order recipients.
- **Types of Personal Data:**
  - conversation/message content provided by End Customers (free text — may contain any data the
    End Customer chooses to type);
  - contact data: email address, phone number;
  - order PII: name, phone, email, delivery address, order comments;
  - identifiers: pseudonymous widget anonymous ID; short "memory summary" of a returning End
    Customer; IP address and technical/session metadata.
- **Special-category data:** not intended or required. The Controller must not configure the
  Service to solicit special-category data, and is responsible if End Customers volunteer it in
  free text.
- **Frequency:** continuous, for the duration of the Agreement.

## Annex II — Technical and organisational security measures (Article 32)

{{SERVICE_NAME}} maintains, at minimum:

- **Tenant isolation.** PostgreSQL **row-level security** enforced on every tenant-owned table,
  bound to a per-transaction tenant identifier so one Controller's data cannot be read in another's
  context; a dedicated least-privilege application role; a separate role for cross-tenant
  maintenance only; and a **continuously-run cross-tenant access test matrix** in CI.
- **Encryption.** **TLS** for data in transit; **encryption at rest** for the database and backups;
  sensitive connection credentials encrypted with **AES-256-GCM** under a deploy-injected master key
  (managed key service where available), masked in the UI and never logged.
- **Access control.** Least-privilege, authenticated admin access; secrets held in a secrets
  manager/environment, not in source control; **audited support impersonation** with a persistent
  in-app banner while active.
- **Data minimisation for AI.** Masking of email addresses and phone numbers before transmission to
  Model Providers except where the order flow requires them; **no-training** and
  **zero-/limited-retention** Model-Provider API terms.
- **Resilience and recovery.** Managed PostgreSQL with **point-in-time recovery** and periodic
  tested restores; segregated background-job queues; rate limiting and abuse controls; bot
  mitigation (Turnstile) on token minting.
- **Logging and monitoring.** Application and LLM-trace observability tagged by tenant and
  conversation (self-hosted); error monitoring; uptime and synthetic checks. Credentials and
  personal data are excluded from logs.
- **Deletion.** Configurable retention with scheduled hard-deletion; per-End-User erasure and order
  PII scrub, including deletion of linked observability traces.
- **Breach response.** A documented process to detect, assess, and notify per Section 5.

*[Flag: this Annex must be kept accurate as the system evolves; a lawyer/security lead should
confirm it before it is offered contractually.]*

## Annex III — Authorised subprocessors

The current list (kept in sync with Privacy Policy §6):

| Subprocessor | Purpose | Controller Personal Data processed | Location |
|---|---|---|---|
| {{MODEL_PROVIDER}} (via self-hosted LiteLLM gateway) | AI inference & embeddings | conversation context, retrieved snippets (identifiers masked except order flow) | {{MODEL_PROVIDER_REGION}} |
| {{HOSTING_PROVIDER}} | Hosting, managed database, backups | all Controller Personal Data at rest | {{HOSTING_REGION}} |
| Cloudflare | Bot mitigation (Turnstile), edge/CDN, R2 object storage | IP, challenge tokens, widget image uploads | global / {{R2_REGION}} |
| {{EMAIL_PROVIDER}} | Transactional/hand-off email | End-Customer contact details included in hand-off notifications | {{EMAIL_PROVIDER_REGION}} |
| Messaging channels — Telegram; Meta (WhatsApp/Messenger/Instagram) — **Phase 3** | Message delivery on channels the Controller connects | channel messages and contact data | {{CHANNEL_REGION}} |

*Note: the payment processor ({{PAYMENT_PROCESSOR}}) processes the Controller's own billing data,
not End-Customer Personal Data, and is therefore addressed in the Privacy Policy rather than this
Annex. Self-hosted observability (Langfuse) runs in {{SERVICE_NAME}}'s own infrastructure and is not
an external subprocessor unless a hosted tier is adopted.*

## Annex IV — Transfer mechanism / Standard Contractual Clauses

*[To be completed by counsel: applicable SCC module(s) (likely Module Two, controller-to-processor),
docking clause, options selected (e.g. Clause 7, Clause 9(a) general authorisation with the notice
period in Section 4.3, Clause 11 redress, Clause 17 governing law, Clause 18 forum), and any Georgian
-law equivalents. Complete before the DPA is offered to Clients.]*

---

*End of Data Processing Addendum (template v0.1.0-draft). Not legal advice. Lawyer review required.*
