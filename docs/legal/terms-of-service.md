# Terms of Service

    Document:      Terms of Service
    Version:       0.1.0-draft
    Status:        TEMPLATE — NOT YET IN EFFECT
    Effective:     {{EFFECTIVE_DATE}}
    Governing law: {{GOVERNING_LAW}} (default: laws of Georgia)
    Applies to:    {{SERVICE_NAME}} (chaty), operated at {{SERVICE_URL}} (chaty.ge)

> **IMPORTANT — LAWYER REVIEW REQUIRED BEFORE USE.**
> This is an engineering-drafted template, not legal advice, and it is not fit to
> publish as-is. A qualified lawyer admitted in the operating jurisdiction (Georgia)
> and familiar with EU consumer/e-commerce law must review, complete every
> `{{PLACEHOLDER}}`, and confirm the liability cap, consumer-withdrawal carve-outs,
> and governing-law/dispute clauses before this document binds anyone. See
> `README.md` for the placeholder glossary and the lawyer checklist.

---

## 1. Who these Terms are between

These Terms of Service ("**Terms**") are a binding agreement between:

- **{{LEGAL_ENTITY_NAME}}**, {{LEGAL_ENTITY_FORM}}, registered under number
  {{REGISTRATION_NUMBER}} at {{REGISTERED_ADDRESS}}, {{JURISDICTION}} ("**{{SERVICE_NAME}}**",
  "**we**", "**us**", "**our**"); and
- the business or individual that registers for or uses the Service (the "**Client**",
  "**you**", "**your**").

By creating an account, clicking "I agree", accepting these Terms in the sign-up flow,
or using the Service, you confirm that you have read and accept these Terms, the
[Privacy Policy](./privacy-policy.md), the [Credit & Refund Policy](./credit-refund-policy.md),
and — where you process personal data of your own end customers through the Service —
the [Data Processing Addendum](./dpa.md) (together, the "**Agreement**"). If you accept on
behalf of an organisation, you warrant that you are authorised to bind it.

We record the version of each document you accepted and the timestamp of acceptance
(see `README.md`, "Acceptance mechanism"). Your continued use after a new version takes
effect, or your explicit re-acceptance, constitutes acceptance of the updated version.

## 2. Definitions

- **Service** — the {{SERVICE_NAME}} multi-tenant AI customer-support and sales platform: the
  admin dashboard, the embeddable chat widget, connected messaging channels, the AI Agent,
  and related APIs and features described at {{SERVICE_URL}}.
- **AI Agent** ("**Agent**") — the automated, large-language-model-driven assistant that
  generates replies to your End Customers based on your Knowledge Base and product catalog.
- **Knowledge Base** — the content you provide or connect to the Service: crawled website
  pages, uploaded documents, FAQs, business facts, product catalog data, tone/persona
  configuration, and any other material you supply for the Agent to use.
- **End Customer** — a natural person who interacts with your Agent through your widget or a
  connected channel.
- **Credits** — the prepaid units of Service consumption. **One (1) Credit equals one (1)
  AI-generated reply.** Credits are governed by Section 6 and the Credit & Refund Policy.
- **Model Provider / Third-Party Services** — the AI model providers, payment processor,
  hosting and database providers, content-delivery and bot-mitigation providers, email
  provider, and messaging channels (e.g. Telegram, Meta/WhatsApp/Messenger/Instagram) that
  the Service depends on. See the [Privacy Policy](./privacy-policy.md) subprocessor list.

## 3. The Service and your account

3.1. **Eligibility.** You must be at least 18 and capable of forming a binding contract.
The Service is designed for businesses; if you register as a consumer, mandatory consumer
protections in your jurisdiction still apply and prevail over any conflicting term here.

3.2. **Registration.** You must provide accurate account information and keep it current.
You are responsible for safeguarding your credentials and for all activity under your account.

3.3. **Changes to the Service.** The Service is under active development. We may add, modify,
or remove features. We will not materially degrade a paid feature you actively rely on without
reasonable notice where practicable.

## 4. The AI Agent — nature, limitations, and your responsibility

**This Section is central. Read it. It allocates the risk that AI-generated replies may be
wrong, and it exists because a business was held liable for its chatbot's invented policy
(the *Moffatt v. Air Canada* decision, British Columbia Civil Resolution Tribunal, 2024).
Our guardrails reduce that risk; they do not transfer it away from you.**

4.1. **AI replies are informational and automated.** The Agent produces replies
algorithmically. Replies are generated primarily from *your* Knowledge Base and catalog and
may contain errors, omissions, or outdated information. The Agent does not exercise human
judgment and is not a substitute for professional, legal, medical, financial, or safety advice.

4.2. **You own and are responsible for your Knowledge Base.** You represent that you have the
rights to all content you supply or connect, that it is accurate and lawful, and that you are
solely responsible for what it causes the Agent to say. You are responsible for reviewing your
Agent's behaviour — including via the admin playground — before deploying it and on an ongoing
basis. **You are responsible, as against your End Customers, for the representations,
prices, offers, availability, and commitments your Agent communicates on your behalf**, to the
same extent as if a human agent of yours had made them. Configuring the Agent is your act of
publication.

4.3. **What we provide to reduce risk (not eliminate it).** We provide, and you must not
disable except as permitted: (a) a **human hand-off** capability so an End Customer can always
reach a person, and controls to pause the Agent; (b) automated grounding and output guards
that constrain the Agent to your supplied prices, stock, and facts (as described in our
documentation), which reduce but do not guarantee against error; and (c) an **AI-disclosure
notice** in the widget (see Section 4.5 and the [AI Disclosure](./ai-disclosure.md) document).
These are mitigations. **We do not warrant that Agent replies are accurate, complete, current,
or fit for any purpose, and we are not a party to, and assume no liability for, any contract,
offer, promise, price, or representation made between you and an End Customer.**

4.4. **Your operational duties.** You will: keep your Knowledge Base, prices, and stock data
accurate and current; monitor conversations and hand-offs and respond to End Customers within
a reasonable time; not configure the Agent to make binding commitments (discounts, refunds,
guarantees, delivery promises) you are unwilling to honour; and maintain human oversight
appropriate to your use case and to applicable law, including the EU AI Act where it applies to
you as a deployer.

4.5. **AI disclosure is mandatory.** The Service discloses to End Customers, by default and in
the interaction itself, that they are chatting with an AI system. This aligns with
transparency duties such as Article 50 of the EU AI Act. You must not disable, obscure, or
misrepresent this disclosure, and you must not present the Agent as a human. See
[ai-disclosure.md](./ai-disclosure.md).

4.6. **High-risk and prohibited contexts.** You must not deploy the Agent as the authoritative
source for regulated advice (medical, legal, financial, or safety-critical), for decisions
producing legal or similarly significant effects on individuals, or in any manner prohibited by
the EU AI Act or other applicable law. Such uses are your sole responsibility and are a breach
of these Terms.

## 5. Acceptable Use

You will not, and will not permit anyone to:

- upload, connect, or process content you do not have the rights to, or that is unlawful,
  infringing, defamatory, obscene, or harmful;
- upload personal data of third parties into the Knowledge Base without a lawful basis (the
  Knowledge Base is for your business content, not for personal-data corpora);
- use the Service to generate or distribute spam, deceptive, fraudulent, discriminatory, or
  harassing content, or content that impersonates a person or misrepresents the Agent as human;
- attempt to defeat tenant isolation, access another tenant's data, probe, scan, or circumvent
  security, rate limits, credit metering, or usage caps;
- reverse engineer, decompile, resell, sublicense, or white-label the Service except under a
  separate written agreement;
- inject instructions intended to make the Agent bypass its guardrails, leak system prompts, or
  make commitments outside your Knowledge Base (note that we treat such attempts as security
  events);
- use the Service to build a competing product, or for automated bulk extraction of the Service;
- deploy the Service in a manner that violates the EU AI Act, GDPR, the Georgian Law on
  Personal Data Protection, applicable consumer-protection or e-commerce law, or the terms of any
  connected Third-Party Service (including Meta and Telegram platform policies).

We may suspend or throttle the Service, or remove content, to stop a violation, a security
threat, abuse, or a runaway cost condition, with notice where practicable.

## 6. Prepaid Credits and billing

6.1. **Credits are prepaid consumption units.** One Credit is consumed per AI reply. Credits
are metered internally; you buy them in packs through our payment processor
({{PAYMENT_PROCESSOR}}). Human replies and admin playground tests do not consume Credits.

6.2. **Purchase and price.** Prices, pack sizes, and applicable taxes are shown at purchase.
Prices may change prospectively; changes do not affect Credits you have already bought.

6.3. **Consumption and recognition.** A Credit is reserved before each AI reply and refunded to
your balance automatically if no reply is delivered. Credits are consumed on a first-purchased,
first-used (FIFO) basis. We recognise revenue on consumption; until consumed, Credits are a
prepayment for future Service and are not electronic money, a deposit, or a stored-value
instrument, and carry no cash value.

6.4. **Twelve-month expiry.** Credits expire **twelve (12) months after the date of purchase**
if not consumed. Expired Credits are forfeited without refund and are removed from your
balance. We may notify you before expiry as a courtesy, but non-receipt of a notice does not
extend the expiry.

6.5. **Non-refundable except as stated.** Credits are **non-refundable** except as set out in
the [Credit & Refund Policy](./credit-refund-policy.md) and except where a refund is required by
mandatory applicable law (including any mandatory consumer-withdrawal right). Consumed and
expired Credits are not refundable.

6.6. **Zero balance.** When your balance reaches zero, the Agent stops generating AI replies and
the widget degrades gracefully to a contact-capture form; End Customers are not shown an error.
You remain responsible for responding to captured contacts.

6.7. **Taxes.** Prices are exclusive of VAT and other applicable taxes unless stated. You are
responsible for taxes arising from your use, other than taxes on our net income. Where we or
our payment processor are required to collect tax, it will be added at checkout.

## 7. Service availability and third-party dependencies

7.1. **"As available."** Except for any separate written service-level agreement, the Service is
provided on an "as is" and "as available" basis without an uptime guarantee.

7.2. **Third-party dependence.** The Service relies on Third-Party Services outside our control —
including AI Model Providers, the payment processor, hosting and database providers, content
delivery and bot-mitigation providers, and messaging channels (Telegram; Meta for
WhatsApp/Messenger/Instagram). **We are not responsible for outages, latency, rate limits,
policy or API changes, price changes, suspensions, or discontinuations of any Third-Party
Service, or for any resulting unavailability, degradation, or data loss of the Service.** Your
use of a connected channel is also subject to that provider's own terms; obtaining and
maintaining any required third-party account, credential, verification, or platform approval is
your responsibility.

7.3. **Model changes.** We may change the underlying AI model(s) to maintain quality, cost, or
availability, subject to our internal quality gates.

## 8. Intellectual property

8.1. **Our IP.** We and our licensors own the Service, its software, models integration,
documentation, and trademarks. We grant you a limited, non-exclusive, non-transferable,
revocable licence to use the Service during the term, solely as permitted here.

8.2. **Your content.** You retain all rights in your Knowledge Base and your data. You grant us a
worldwide, non-exclusive licence to host, process, transmit, and display your content, and to
transmit it to subprocessors, **solely to provide, secure, and support the Service** and as
described in the Privacy Policy and DPA. We do not sell your content and do not use End-Customer
personal data to train models; see the Privacy Policy for Model-Provider data terms.

8.3. **Feedback.** If you give us feedback, we may use it without restriction or obligation.

## 9. Term, suspension, and termination

9.1. **Term.** The Agreement runs from acceptance until terminated.

9.2. **Termination by you.** You may stop using the Service and close your account at any time.

9.3. **Termination or suspension by us.** We may suspend or terminate for material breach
(including any Acceptable Use or payment breach), for legal or security reasons, or if a
Third-Party Service dependency makes provision impracticable. We will give notice and, where the
breach is curable, a reasonable chance to cure, except where immediate action is needed to
prevent harm, abuse, or unlawful activity.

9.4. **Effect of termination.** On termination: the licence ends; you must stop using the
Service; we delete or return your data per the Privacy Policy and DPA and applicable retention
periods; and **unconsumed Credits are forfeited if we terminate for your material breach or
Acceptable-Use violation; otherwise unconsumed, unexpired Credits are handled under the Credit
& Refund Policy.** Sections that by nature survive (including 4, 8, 10, 11, 12, 14) survive
termination.

## 10. Disclaimers

To the maximum extent permitted by applicable law, and without limiting Section 4: the Service
and all Agent output are provided without warranties of any kind, express or implied, including
merchantability, fitness for a particular purpose, non-infringement, accuracy, and
availability. We do not warrant that the Service or any reply will be uninterrupted, error-free,
accurate, complete, current, or secure. Nothing in this Section limits liability that cannot be
limited under mandatory law, including for death or personal injury caused by negligence, fraud,
or wilful misconduct.

## 11. Limitation of liability

11.1. To the maximum extent permitted by applicable law, neither party is liable for indirect,
incidental, special, consequential, exemplary, or punitive damages, or for lost profits,
revenue, goodwill, or data, arising out of or related to the Agreement, even if advised of the
possibility.

11.2. **Cap.** To the maximum extent permitted by applicable law, our total aggregate liability
arising out of or related to the Agreement is limited to the greater of (a) the total amounts
you paid us for the Service in the **{{LIABILITY_CAP_PERIOD}}** (default: twelve (12) months)
immediately before the event giving rise to the claim, or (b) **{{LIABILITY_CAP_FLOOR}}**
(default: EUR 100). *[Flag: the cap amount and period are a commercial/legal decision — see
README.]*

11.3. **Air Canada allocation.** Without limiting the above, **you are responsible for claims,
losses, fines, and liabilities arising from your Agent's replies to your End Customers, from
your Knowledge Base, and from your configuration of the Agent**, and Section 12 (Indemnity)
applies. This reflects that, as between you and us, you control what the Agent is told to
represent to your customers.

11.4. These limits do not apply to liabilities that cannot be excluded or limited under
mandatory applicable law (e.g. mandatory consumer rights, GDPR/data-protection statutory
liability to data subjects, fraud, or wilful misconduct).

## 12. Indemnification

You will defend, indemnify, and hold us harmless from third-party claims, damages, fines, and
reasonable costs (including legal fees) arising from: (a) your Knowledge Base or content; (b)
your Agent's replies, offers, prices, or commitments to your End Customers; (c) your breach of
the Agreement or of applicable law (including data-protection, consumer, and AI-transparency
law); or (d) your use of a connected Third-Party Service in breach of its terms. We will notify
you of the claim, let you control the defence (with our right to participate), and reasonably
cooperate. You may not settle in a way that admits our fault or imposes obligations on us
without our consent.

## 13. Data protection

Our processing of personal data is described in the [Privacy Policy](./privacy-policy.md). Where
you use the Service to process personal data of your End Customers, **you are the data
controller and we are your processor**, and the [Data Processing Addendum](./dpa.md) applies and
is incorporated into these Terms. In case of conflict on data-protection matters, the DPA
prevails.

## 14. Changes, governing law, and general terms

14.1. **Changes to the Terms.** We may update these Terms. We will post the new version with a
new version number and effective date and, for material changes, give reasonable notice and,
where required, ask you to re-accept. Changes do not apply retroactively to Credits already
purchased or to disputes already arisen.

14.2. **Governing law and disputes.** The Agreement is governed by {{GOVERNING_LAW}} (default:
the laws of Georgia), without prejudice to mandatory consumer protections of a consumer's
country of residence. Disputes are subject to {{DISPUTE_FORUM}} (default: the competent courts of
{{JURISDICTION}}). *[Flag: for EU consumer clients, an EU forum/consumer-law carve-out may be
mandatory — see README.]*

14.3. **Assignment.** You may not assign the Agreement without our consent; we may assign it to
an affiliate or in connection with a merger, acquisition, or sale of assets.

14.4. **Entire agreement; severability; no waiver.** The Agreement is the entire agreement on its
subject matter. If a provision is unenforceable, the rest remains in effect. Failure to enforce
a right is not a waiver.

14.5. **Notices; force majeure.** Notices to you may be sent to your account email. Neither party
is liable for delay or failure due to events beyond its reasonable control.

14.6. **Contact.** {{LEGAL_ENTITY_NAME}}, {{REGISTERED_ADDRESS}} — {{CONTACT_EMAIL}}.

---

*End of Terms of Service (template v0.1.0-draft). Not legal advice. Lawyer review required.*
