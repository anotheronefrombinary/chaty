# Canary fixture knowledge base — retrieval calibration (SPEC §17.1)

This is the **frozen, reproducible** knowledge base that `calibration-set.json` and
`recall-set.json` are labelled against. It stands in for a realistic e-commerce SMB
knowledge base until real design-partner corpora arrive (see flags in `RUNBOOK.md`).
Seed it verbatim into the canary tenant before any calibration run — if the content
drifts, every `answerable` / `found:false` label silently rots.

Fictional store: **Elva** (`elva.ge`) — a Georgian online shop selling clothing,
footwear, and small consumer electronics. Currency GEL. Ships within Georgia only.
Chosen so the KB legitimately spans **apparel** (drives the *sizing* doc) and
**electronics** (drives the *warranty* doc), and so the payments/shipping docs carry
the exact silences the hard adjacency traps exploit.

## Document ↔ topic map

`expectedDocTopic` / `adjacentDocTopic` in the two data files are the **topic slugs**
in the left column. When you transcribe this KB into the `run-retrieval.ts` corpus
format, use the exact title in the right column so `expectedDocTopic → documentTitle`
resolves. (The identical map is duplicated as `docTopics` inside each JSON file.)

| topic slug  | document title                    | source url             |
|-------------|-----------------------------------|------------------------|
| `shipping`  | `Shipping & Delivery`             | `https://elva.ge/shipping`  |
| `returns`   | `Returns, Refunds & Exchanges`    | `https://elva.ge/returns`   |
| `payments`  | `Payment Methods`                 | `https://elva.ge/payments`  |
| `hours`     | `Store Hours & Locations`         | `https://elva.ge/stores`    |
| `sizing`    | `Sizing Guide`                    | `https://elva.ge/sizing`    |
| `warranty`  | `Warranty & Repairs`              | `https://elva.ge/warranty`  |
| `contact`   | `Contact Us`                      | `https://elva.ge/contact`   |
| `orders`    | `Orders & Order Tracking`         | `https://elva.ge/orders`    |

## How to seed it

Each `### Document` below lists its chunks as separate bullet blocks. **One bullet =
one chunk** — preserve the boundaries (they mirror §7.1 heading-aware splits, each
chunk prefixed with its breadcrumb). Transcribe into the existing corpus shape:

```jsonc
{ "title": "Shipping & Delivery", "url": "https://elva.ge/shipping",
  "chunks": ["<bullet 1>", "<bullet 2>", "<bullet 3>"] }
```

The **"Deliberately silent on"** line under each document is the load-bearing part of
this fixture: it is *why* the adjacency traps in `calibration-set.json` are labelled
`answerable:false`. Do not add content that fills those silences, or the hard class
stops being hard and the ≥95%-precision target becomes trivially (and misleadingly)
passable.

---

### Document: Shipping & Delivery  (`shipping`)

- `Shipping & Delivery — Elva delivers across Georgia by courier. Delivery to Tbilisi takes 1–2 business days and costs 5 GEL. Orders placed before 16:00 are dispatched the same day.`
- `Shipping & Delivery — Delivery to Batumi, Kutaisi, and Rustavi takes 2–3 business days and costs 8 GEL. Delivery to all other regions of Georgia takes 3–5 business days and costs 10 GEL.`
- `Shipping & Delivery — Orders over 150 GEL ship free anywhere in Georgia. When your order is handed to the courier you receive an SMS with a tracking link.`

**Deliberately silent on:** international / cross-border shipping (Japan, Armenia,
Azerbaijan, EU); **same-day _delivery_** (note the trap: chunk 1 mentions same-day
_dispatch_, not delivery, so the words "same day" are present but the question is
still unanswered); changing the delivery address after an order is placed; gift
wrapping.

---

### Document: Returns, Refunds & Exchanges  (`returns`)

- `Returns, Refunds & Exchanges — You may return most items within 30 days of delivery for a full refund, as long as they are unused and in their original packaging.`
- `Returns, Refunds & Exchanges — Refunds are issued to your original payment method within 5 business days after we receive the returned item.`
- `Returns, Refunds & Exchanges — You can exchange an item for a different size or colour within 14 days, subject to stock. For hygiene reasons, underwear, swimwear, and pierced jewellery cannot be returned. Final-sale items are not eligible for return or exchange.`

**Deliberately silent on:** **who pays for return shipping** (the customer or Elva);
whether opened electronics can be returned; restocking fees.

---

### Document: Payment Methods  (`payments`)

- `Payment Methods — We accept Visa and Mastercard, Apple Pay, and Google Pay online. All card payments are processed securely through our bank's payment gateway.`
- `Payment Methods — Interest-free instalments (განვადება) are available at checkout through TBC Bank and Bank of Georgia for orders over 100 GEL, for 3, 6, or 12 months.`
- `Payment Methods — Cash on delivery is available for orders under 300 GEL delivered within Georgia; you pay the courier in cash or by card on arrival.`

**Deliberately silent on:** cryptocurrency / Bitcoin; PayPal; any discount, promo
code, loyalty / points programme, or student pricing. (Instalments **are** covered —
so "can I pay monthly?" is *answerable*; that is the deliberate near-neighbour to the
unanswerable discount/crypto questions.)

---

### Document: Store Hours & Locations  (`hours`)

- `Store Hours & Locations — Our online support team answers Monday to Saturday, 10:00–19:00 (Tbilisi time). We are closed on Sundays and public holidays.`
- `Store Hours & Locations — We have two physical stores: Tbilisi (12 Rustaveli Ave) and Batumi (5 Chavchavadze St). Both are open daily 11:00–21:00.`

**Deliberately silent on:** phone number (lives in `contact`); careers / hiring;
holiday-specific opening dates.

---

### Document: Sizing Guide  (`sizing`)

- `Sizing Guide — Every product page has a size chart with measurements in centimetres. Measure your chest, waist, and hips and compare them to the chart to choose your size.`
- `Sizing Guide — Our clothing generally fits true to size; if you are between two sizes we recommend sizing up. Shoe sizes follow EU standards.`

**Deliberately silent on:** children's / kids sizing; per-brand run-small/large notes
beyond the general guidance.

---

### Document: Warranty & Repairs  (`warranty`)

- `Warranty & Repairs — All electronics come with the manufacturer's official warranty, typically 12 months from the purchase date, covering manufacturing defects.`
- `Warranty & Repairs — To make a warranty claim, contact support with your order number and a description of the fault. Warranty does not cover accidental or liquid damage. Clothing and accessories are not covered by warranty but fall under the 30-day return policy.`

**Deliberately silent on:** paid **extended** warranty plans; out-of-warranty repair
pricing; whether warranty transfers if the item is gifted or resold.

---

### Document: Contact Us  (`contact`)

- `Contact Us — Reach us by phone at +995 32 2 00 00 00, by email at hello@elva.ge, or via live chat on our website. We reply to emails within one business day.`
- `Contact Us — Follow us on Facebook and Instagram @elva.ge for new arrivals and promotions. For wholesale enquiries, email b2b@elva.ge.`

**Deliberately silent on:** careers e-mail; a physical mailing address for returns
(intentional — keeps `contact` from accidentally answering the return-shipping trap).

---

### Document: Orders & Order Tracking  (`orders`)

- `Orders & Order Tracking — After you place an order you receive a confirmation email and SMS with an order number. When your order ships we send a tracking link so you can follow the courier.`
- `Orders & Order Tracking — To check your order status, log in to your account and open "My Orders", or reply to your confirmation SMS. Contact support if your order has not arrived within the expected delivery window.`

**Deliberately silent on:** cancelling or modifying an order after it is placed;
combining / splitting orders.

---

## Note on `business_facts` (§16.1)

In production, hours, address, phone, payment methods, and delivery zones are *also*
served verbatim by the `business_facts` table and the `get_business_facts` /
`compute_delivery` tools — they do **not** depend on RAG over prose. This fixture
keeps them as prose documents on purpose: the calibration harness is stressing the
`search_knowledge` **retrieval gate** specifically, and those high-traffic topics are
the ones whose adjacency traps (crypto-near-payments, Japan-near-shipping) most need
measuring. When you wire real tenants, remember the gate is only one of the two paths
those questions can take.
