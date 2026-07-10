# AI Disclosure — default notice and rationale

    Document:  AI Disclosure (widget notice + rationale)
    Version:   0.1.0-draft
    Status:    TEMPLATE / GUIDANCE — copy is usable; legal rationale needs review
    Effective: {{EFFECTIVE_DATE}}
    Applies to: the chaty widget and every channel where the Agent replies
    Relates to: SPEC §14.3 (settings.ai_disclosure, default on), §13, §16; Terms of Service §4.5

> **IMPORTANT — LAWYER REVIEW REQUIRED BEFORE USE.**
> The disclosure *copy* below is safe, plain-language, and ready to ship as a default.
> The *legal rationale* (EU AI Act Article 50, Georgian and general consumer-transparency
> duties) is engineering-drafted and must be confirmed by counsel — especially who counts
> as the "provider" versus "deployer" of the AI system, and whether your specific use is in
> scope. Not legal advice. See `README.md`.

---

## 1. The default disclosure line

Shown by default in the widget header, on first open, and perceivable in the interaction itself
(not buried in Terms). Controlled by `settings.ai_disclosure`, **default ON**.

**English (default):**
> **You're chatting with an AI assistant.** It can make mistakes — ask for a human anytime.

Short form (space-constrained launchers / headers):
> **AI assistant** · ask for a human anytime

**Georgian (ka):**
> **თქვენ ესაუბრებით AI ასისტენტს.** მას შეცდომა შეიძლება მოუვიდეს — ნებისმიერ დროს
> მოითხოვეთ ოპერატორი.

**Russian (ru):**
> **Вы общаетесь с ИИ-ассистентом.** Он может ошибаться — в любой момент можно позвать
> человека.

Design notes:
- The line pairs the **AI identity** ("you're chatting with an AI") with the **two mitigations that
  matter legally**: it can be wrong, and a human is always reachable. That combination supports both
  the transparency duty and the Air Canada liability posture (Terms §4).
- The AI already replies in the End Customer's language; the disclosure string should be localised
  per the tenant's widget-chrome language setting, and the Client may edit wording but should not be
  able to remove the AI identity (see Section 4).

## 2. Where and how it must appear

- **In the interaction**, before or at the very start of the conversation — a header label plus (on
  first open) a visible first-message notice. Not only in the Terms, a tooltip, or metadata.
- **Persistently discoverable** — the AI identity should remain visible or one tap away throughout,
  not shown once and hidden.
- **On every channel** the Agent answers on (widget today; Telegram/WhatsApp/Messenger/Instagram in
  Phase 3), a first-contact AI notice should be sent, adapted to that channel's format.
- **Not contradicted** — the Agent is configured never to claim to be a human; if asked, it says it
  is an AI assistant and offers a human.

## 3. Why this is default-on: the rationale

### 3.1 EU AI Act — Article 50(1) transparency

Article 50(1) of the EU AI Act requires that **AI systems intended to interact directly with
natural persons be designed and developed so that those persons are informed they are interacting
with an AI system**, unless that is **obvious** to a reasonably well-informed and observant person
given the context. A customer-support chat bubble on a store's website is a paradigm in-scope case,
and it is **not** safe to assume it is "obvious".

Key points confirmed from the current AI Act guidance (verify with counsel for your exact set-up):

- The obligation primarily falls on the **provider** of the AI system — the party that develops the
  system and places it on the market. As the builder of the chat Agent, **chaty is squarely in the
  provider role**, which is why the disclosure ships **on by default** rather than left to each
  Client. (The Client may additionally be a **deployer** with its own duties.)
- The notice must be **perceivable in the interaction itself**. A statement buried in terms and
  conditions, a metadata-only watermark, or a vague reference to an "assistant" is treated as
  **insufficient**. This is why the disclosure is a visible line in the widget, given "before or at
  the very beginning" of the conversation.
- **Timing:** these transparency obligations become **applicable from 2 August 2026**. *(As of this
  draft, that date is imminent — treat the disclosure as a launch requirement, not a later polish
  item.)*
- **Stakes:** infringement of the Article 50 transparency duties can attract administrative fines
  reported at up to **EUR 15 million or 3% of total worldwide annual turnover**, whichever is higher.
- **Related duty (Art. 50(2)):** where AI **generates or manipulates** image/audio/video/text
  content, that content must generally be marked as AI-generated. For a text support chat the
  interaction-level disclosure above is the operative duty; note this second obligation if the
  product ever produces synthetic media.

### 3.2 Georgian and general consumer-transparency duties

Operating from Georgia, chaty and its Clients are also subject to Georgian consumer-protection and
data-protection expectations of **fair and non-deceptive dealing**. Presenting an automated system
as if it were a human, or hiding that replies are machine-generated, risks being treated as a
misleading practice independently of the EU AI Act. The default disclosure is the simplest way to
stay on the right side of that line in every market. *[Flag: confirm the specific Georgian consumer
-law basis and any sector rules with counsel.]*

### 3.3 It also reduces the Air Canada liability

Beyond compliance, disclosure supports the liability posture in Terms §4: a customer who is told up
front that they are talking to an AI that "can make mistakes", and who can reach a human anytime, is
on clearer notice than one who believed they were dealing with an authoritative human agent. It does
**not** transfer responsibility for what the Agent says (the Client remains responsible for its
Knowledge Base and configuration), but it is part of the reasonable-mitigation story.

## 4. Guidance to Clients (and product defaults)

- **Keep the disclosure on.** The [Terms of Service §4.5](./terms-of-service.md) prohibit disabling,
  obscuring, or misrepresenting it. Recommended product behaviour: allow Clients to **edit the
  wording and translate it**, but **not** to remove the AI-identity element or the human-handoff
  affordance.
- **Never present the Agent as human**, name it in a way that implies a specific real person, or
  imply that its replies are individualised human advice.
- **Keep human handoff reachable** and staffed within a reasonable time — it is both a legal
  mitigation and a UX expectation set by the disclosure.
- **If a Client operates in the EU/EEA**, remind it that it may have its own **deployer**
  obligations under the EU AI Act and should take its own advice.

## 5. Recommended implementation defaults (non-binding, for the product team)

- `settings.ai_disclosure`: **default ON**; wording editable, identity element non-removable.
- Render the notice in the widget header and as a first-message system note; localise per widget
  language.
- Emit a first-contact AI notice on every non-widget channel adapter.
- Ship a standing Agent rule: if asked "are you a bot/human?", state it is an AI assistant and offer
  a human.

---

*End of AI Disclosure (template v0.1.0-draft). Copy is usable; legal rationale requires review.
Not legal advice.*
