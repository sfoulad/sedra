# Living Workforce: capability roadmap for missing capabilities (planning only)

Status: **planning only. No implementation, no paid service, no live financial capability.**
- No paid service is added, and no live financial capability is enabled, without the owner's explicit approval
  (Decisions log D5 in `living-workforce-core.md`; `sedra-cost-control`).
- **Live payments stay disabled** (`SEDRA_LIVE_PAYMENTS_ENABLED` unset).
- Every item marked "adds cost: owner approval required" needs that approval before any account is opened.
- Provider names are candidates to evaluate, not endorsements.
- Facts about third parties are **to verify** at evaluation time.

This roadmap covers the capabilities that block skills in the catalogue (`living-workforce-skill-catalogue.md` §4).
Per D2, no BLOCKED skill is implemented until its capability is available and approved.

Priority order (from catalogue §4, by skills unblocked and merchant value):
1. Customer messaging channels with consent.
2. Support inbox.
3. Live payments and settlement.
4. Feedback store.
5. Courier tracking.
6. Purchasing and suppliers.
7. Cost of goods.
8. Waitlist.
9. Invoicing: VAT and invoices (future).
10. Point of Sale (future).

## 1. Customer messaging channels with consent

**Current state (verified).**
- Consent exists per business: `foulad_customer_relationship.marketing_consent`, with `consent_updated_at`,
  `consent_source` and `communication_preferences`. Customers set it through
  `POST /sedra/customer/account/preferences`, which keeps transactional messages separate.
- Email: an adapter exists (`lib/foulad/email.ts`, Resend over HTTPS) but is inactive (no key). PR #40 adds a
  provider adapter with optional Cloudflare Email Service, inert unless chosen. PR #46 is the operational email
  proposal on Cloudflare, and the email channel follows it; this roadmap does not duplicate it.
- SMS: only Firebase phone verification, on the Spark plan with test numbers. There is no outbound SMS.
- WhatsApp: none.
- Push and the in-app inbox exist for the business's team, not for customers.

**Native on the existing architecture (free).**
- Message templates (en/ar).
- A consent check at send time.
- Per-customer frequency limits (dedupe and quiet hours, core §7).
- An outbound message log per business: a run-log entry with the template id and the consent record, no message
  body containing personal data.
- An unsubscribe link and handler that writes consent.
- Separation of transactional and marketing messages.

**External provider needed.**
- Email: per #46 (Cloudflare Email Service) or #40's adapter candidates.
- SMS: international aggregators with Gulf coverage, and local Bahraini operators' bulk SMS services (to verify).
  Sender ID registration rules apply in Bahrain (to verify).
- WhatsApp: Meta's WhatsApp Business Platform directly, or through a business solution provider. Template approval
  and opt-in rules apply.

**Cost.**
- Email: low usage-based cost at the provider. "adds cost: owner approval required" unless within a free tier
  (#46).
- SMS: per message. "adds cost: owner approval required".
- WhatsApp: per conversation or message. "adds cost: owner approval required".

**Security, compliance, consent.**
- Bahrain's Personal Data Protection Law (to verify the applicable articles); marketing only with recorded
  consent; opt-out in every marketing message.
- Transactional messages limited to the order relationship.
- Provider keys only on the production backend, never in development (same rule as the Claude key).
- No customer personal data in logs.

**Unblocks.** `sales.pickup_ready@1`, `marketing.abandoned_checkout@1`, `marketing.welcome_series@1`,
`marketing.winback@1`, `inventory.back_in_stock_waitlist@1` (with the waitlist), `support.post_delivery_feedback@1`
(with the feedback store).

**Phases.**
1. Native: templates, the consent check, the message log and unsubscribe (free).
2. Email for transactional messages per #46 (owner approval).
3. Email for marketing behind consent.
4. SMS or WhatsApp only if the owner approves a provider and cost.

## 2. Support inbox and ticketing

**Current state (verified).**
- No inbox, conversation or ticket model.
- Customer requests exist only as cancel and return requests: order metadata, and the `foulad.customer.request`
  event.
- Customer notes exist (`customers.notes.update`).

**Native (free).**
- A conversation and ticket model in Core: business-scoped, assigned to people or specialists, with statuses and
  SLA deadlines (`next_run_at`).
- Messages from the storefront contact form and from the customer account.
- Order context.
- Saved replies (templates).
- Reply drafts as an AI step under the existing native AI controls, sent only by people.

**External provider needed.**
- Inbound email: Cloudflare Email Routing or the #46 provider (to verify).
- WhatsApp inbound: the WhatsApp Business Platform.
- Optional third-party helpdesks for businesses that already use one: integration only, not required.

**Cost.**
- The native inbox is free (database).
- Inbound channels: "adds cost: owner approval required" where usage-priced.

**Security, compliance, consent.**
- Conversations hold personal data: business-private, with retention per business, export and erasure with the
  customer's data request (`support.data_request@1`).
- Attachments scanned and stored privately.
- An AI reply never goes out without a person.

**Unblocks.** `support.enquiry_inbox@1`, `support.reply_drafts@1`, `support.response_sla@1`.

**Phases.**
1. Native inbox for storefront and customer-account messages (free).
2. Inbound email.
3. WhatsApp (approval).

## 3. Live payments and settlement

**Current state (verified).**
- Gateway adapters for BENEFIT (tranportal), Credimax and Tap exist, with result handling.
- There is a sandbox gateway, offline methods with records, confirmation and reversal, refunds
  (`orders.refund`, `payments.refund_record`), reconciliation and finance reports.
- Live payments are disabled by configuration.
- There is no payment-failure event (gateway results are not emitted as events) and no settlement or payout import.
- Marketplace vendor payouts are recorded by people.
- No Stripe adapter exists, and Stripe's availability for Bahraini merchants is to verify.

**Native (free).**
- Emit a Core event for gateway results, including failures (from the existing result handling).
- A settlement-import model (CSV or report upload first) with reconciliation against captures.
- Fee tracking per method.

**External provider needed.** BENEFIT, Credimax and Tap merchant accounts (Bahrain), each with its own settlement
reports (format to verify); other regional gateways later.

**Cost.** Per-transaction fees charged by acquirers. "adds cost: owner approval required" (live payments are an
owner decision).

**Security, compliance, consent.**
- Central Bank of Bahrain requirements for the merchant and acquirer (to verify).
- PCI DSS scope kept minimal with hosted payment pages (existing adapters).
- The known BENEFIT response-authentication finding (B1 in the adapter) must be resolved before live use.
- No automatic charge retries.

**Unblocks.** `finance.payment_failure_alert@1`, `finance.settlement_monitor@1`.

**Phases.**
1. Native result events and the failure model in sandbox (free).
2. Settlement import from files.
3. Live activation, by owner approval only.

## 4. Feedback and review store (brief)

- **Current state:** none.
- **Native (free):** a feedback record per order (rating plus text), business-private by default; public reviews
  only if the owner decides to host them.
- **External:** none needed.
- **Compliance:** consent to publish; moderation; personal data in the text.
- **Unblocks:** `support.post_delivery_feedback@1` (with a channel), `support.negative_feedback_alert@1`.
- **Phases:** private feedback first; public reviews by owner decision.

## 5. Courier tracking

**Current state (verified).**
- Delivery options with fees (`delivery.options.*`), the delivery address snapshot, shared location links, and
  shipments and deliveries recorded through Medusa fulfilments (`shipment.created`, `delivery.created`).
- No courier integration, no tracking numbers and no courier webhooks.

**Native (free).**
- A tracking number field and a carrier on the fulfilment.
- Manual status updates.
- Late-delivery deadlines (catalogue `support.delivery_issue@1` already works without a courier).

**External provider needed.**
- International express carriers with Bahrain service, the national postal operator, and local last-mile
  companies; each has its own API and webhook availability (to verify).
- Aggregators that wrap several carriers are an option.

**Cost.** Per-shipment carrier fees (the merchant's contract), with possible aggregator fees. "adds cost: owner
approval required" for any Sedra-level account.

**Security, compliance, consent.** The customer's address and phone go to the carrier only for delivery;
signed webhooks; no tracking data used for marketing.

**Unblocks.** `sales.courier_tracking@1`.

**Phases.**
1. Native tracking fields and manual status (free).
2. One carrier integration chosen by the owner.

## 6. Purchasing and suppliers

**Current state (verified).** None: no supplier, purchase order or vendor lead-time data. Marketplace "vendors" are
sellers, not suppliers.

**Native (free).**
- Suppliers, supplier products (cost, lead time, multiple), and purchase orders (draft, sent, received) that update
  inventory on receipt.
- The replenishment report links to drafts.

**External provider needed.** None required. ERP integrations are optional later (owner decision).

**Cost.** None for native.

**Security, compliance, consent.**
- Sending a purchase order is spending: approval_required, with amounts in the preview.
- Supplier contact data is business-private.

**Unblocks.** `inventory.purchase_order_draft@1`; it also supplies lead times to `inventory.reorder_points@1`.

**Phases.**
1. Suppliers and draft POs (free).
2. Receiving updates inventory.
3. Sending POs by email (needs §1).

## 7. Cost of goods (brief)

- **Current state:** no cost field per variant (verified).
- **Native (free):** a cost per variant with effective dates; optional cost from received POs (§6).
- **Compliance:** business-private.
- **Unblocks:** `finance.product_profitability@1`.

## 8. Waitlist (brief)

- **Current state:** none.
- **Native (free):** a "notify me" record per variant and customer (storefront), with consent.
- **External:** a channel from §1.
- **Unblocks:** `inventory.back_in_stock_waitlist@1`.

## 9. Invoicing: VAT and invoices (future; flag `taxes_invoicing`)

Future roadmap only (D13). It does not change Build 13.

**Current state (verified).**
- Bahrain VAT is configured as the default tax rate of the Bahrain region (`BAHRAIN_VAT_RATE` = 10 in
  `provision.ts`), so orders carry tax lines.
- Finance reports include tax totals.
- `foulad_billing_invoice` exists, but only for Sedra's own subscription invoices to businesses, not for a business
  invoicing its customers.
- There is no merchant-to-customer invoice numbering or document, and no VAT return report.

**Native (free).**
- Merchant tax settings: the VAT registration number, and whether prices include VAT.
- Sequential invoice numbering per business and an invoice document per order (en/ar, PDF), credit notes for
  refunds.
- A VAT summary per period built from order tax lines (`finance.month_end_pack@1` uses it).

**External provider needed.** None for invoices. A future e-invoicing or tax-authority integration, if Bahrain
requires one, is to verify and would be a provider decision.

**Cost.** None native. Any e-invoicing service: "adds cost: owner approval required".

**Security, compliance.**
- Bahrain VAT invoice requirements (National Bureau for Revenue; mandatory fields and retention: to verify).
- Invoices are immutable once issued; corrections only by credit note.
- Audit trail; business-private customer data.

**Turns on** `taxes_invoicing`. Supports `finance.month_end_pack@1`.

**Phases.**
1. Tax settings and the VAT summary (free).
2. Invoice documents and credit notes.
3. E-invoicing only if required and approved.

## 10. Point of Sale (future; flag `pos`)

Future roadmap only (D13). It does not change Build 13.

**Current state (verified).**
- The sales-channel catalogue lists `pos` with status `planned`, and inactive (`architecture.ts`).
- The planned food module names POS as a channel.
- A device module exists for vending machines (devices, events, vend transactions; preview), which is a precedent
  for device-signed sales.
- There is no POS app, register, cash drawer or receipt printing.

**Native on the existing architecture.**
- A POS sales channel on Medusa: a dedicated sales channel, stock location and order source.
- Staff sign-in through team roles; cash sessions and float; receipts (en/ar).
- Offline queueing with signed device requests (reusing the device-signing approach of vending).
- Cash payments recorded with the existing offline-payment records.

**External provider needed.**
- Card-present payments need a payment terminal provider or a SoftPOS (tap on phone) provider with Bahrain support
  (BENEFIT and acquirer options: to verify).
- Receipt printers and cash drawers are hardware.

**Cost.** Terminal or SoftPOS fees per transaction, and any device or hardware cost: "adds cost: owner approval
required". No live card payments without owner approval; live payments stay disabled.

**Security, compliance.**
- PCI requirements for card-present payments (provider scope).
- Device enrolment and signing; staff accountability per cash session.
- VAT on receipts (with §9).

**Turns on** `pos`. Unblocks no catalogue skill today. Future skills would be POS-specific (for example cash
session reconciliation under Zain).

**Phases.**
1. A POS channel with cash only in the app (free; native), after §9.
2. Card-present payments only by owner approval.

## 11. Sedra-Apple: app work and screens (Apple to complete)

This section is reserved for Sedra-Apple. It should list, per capability, the screens and flows the app needs (for
example the inbox and conversation views, delivery tracking on the order screen, purchase orders, the feedback list,
messaging consent and templates), with the Build in which they can follow Core's phases. Core changes nothing here.
