/**
 * Authored recipes for the write capabilities that inputs.json does not cover (112 capabilities). Each recipe overrides only
 * what the synthesizer cannot know (ids of fixture entities, enumerations, state); every other required field is generated
 * from the capability's own input schema (lib/synth.mjs), and the unit spec validates the result with the capability's zod
 * schema. Fields:
 *   in        overrides for the call
 *   alt       a different payload for the same idempotency key (default: first free-text value changed)
 *   out       allowed | approval_created (default from the approval class)
 *   db        expected_db for allowed outcomes (default changed_own_only; approvals only_approval)
 *   consumes  fixture variables the call uses up (a state transition, a delete): dry_run, replay and conflict scenarios use
 *             their own copies, own.<var>#dr / #rp / #rc, so one scenario never starves another
 *   pre       steps run first by the same connection; {{step.N.approval_id}} reads their result
 *   profile   force the profile
 *   blocked   { kind, reason }: BLOCKED by a missing feature, provider, fixture or other work (never "not applicable")
 *   assumed   the expected state transition is derived from the lifecycle and is confirmed by the first live run
 */
const own = (v) => `{{own.${v}}}`
const P = (over = {}, extra = {}) => ({ in: over, ...extra })       // proposal / approval class: the approval is created before the handler runs
const D = (over = {}, extra = {}) => ({ in: over, assumed: true, ...extra }) // direct: needs the fixture entity in the right state

const OFF_ERP = { kind: "feature_off", reason: "ERP/accounting emitters are OFF on the local QA stack (flag erp_sync, no ledger); the capability cannot be exercised until the owner enables the accounting integration on a QA business" }
const NO_NET = (what) => ({ kind: "provider", reason: `${what}; the local QA stack has no outbound network or storage provider and no real provider may be used` })
const NO_MKT = { kind: "fixture_seam", reason: "needs a marketplace-mode business with a vendor; the synthetic profile businesses are single-store. The owner must approve using qa-market (a permanent QA business) or a marketplace-mode QA business" }

export const RECIPES = {
  // accounting (ERP/ledger emitters)
  "accounting.opening_balances.capture": { in: {}, blocked: OFF_ERP },
  "accounting.reconcile_held_refund": { in: {}, blocked: OFF_ERP },
  "accounting.retry_failed": { in: {}, blocked: OFF_ERP },
  "accounting.setup_configure": { in: {}, blocked: OFF_ERP },
  "approvals.revise": { profile: "PA", pre: [{ capability: "catalog.variants.delete", input: { id: own("variant_id") } }], in: { approval_id: "{{step.0.approval_id}}", input: { id: own("variant_id") }, reason: "Acceptance revise {{run}}" }, alt: { approval_id: "{{step.0.approval_id}}", input: { id: own("variant_id") }, reason: "Acceptance revise differently {{run}}" }, db: { mode: "only_approval", approval: { capability: "catalog.variants.delete", status: "pending", count: 1, requested_by: "connection" } }, out: "allowed" },

  // bookings (reservations module)
  "bookings.approve": D({ id: own("booking_pending") }, { consumes: ["booking_pending"] }),
  "bookings.assign": D({ id: own("booking_confirmed"), staff_id: own("staff_id") }, { consumes: ["booking_confirmed"] }),
  "bookings.cancel_request": P({ id: own("booking_confirmed"), reason: "Customer asked to cancel {{run}}" }),
  "bookings.check_in": D({ id: own("booking_confirmed") }, { consumes: ["booking_confirmed"] }),
  "bookings.complete": D({ id: own("booking_started") }, { consumes: ["booking_started"] }),
  "bookings.confirm": D({ id: own("booking_held") }, { consumes: ["booking_held"] }),
  "bookings.exceptions.add": D({ owner_type: "location", owner_id: own("booking_location_id"), kind: "time_off", starts_at: "{{in30}}T08:00:00.000Z", ends_at: "{{in30}}T12:00:00.000Z", reason: "Acceptance closure {{run}}" }),
  "bookings.exceptions.remove": D({ id: own("exception_id") }, { consumes: ["exception_id"] }),
  "bookings.no_show": D({ id: own("booking_confirmed") }, { consumes: ["booking_confirmed"] }),
  "bookings.note": D({ id: own("booking_confirmed"), note: "Acceptance note {{run}}" }),
  "bookings.reschedule": D({ id: own("booking_confirmed"), starts_at: own("slot_starts_at_2") }, { consumes: ["booking_confirmed"] }),
  "bookings.resources.upsert": D({ location_id: own("booking_location_id"), name: "Acceptance room {{run}}", type: "room" }),
  "bookings.schedule.set": D({ owner_type: "location", owner_id: own("booking_location_id"), hours: [{ weekday: 1, start_time: "09:00", end_time: "17:00" }] }),
  "bookings.services.upsert": P({ name: "Acceptance service {{run}}", price: 10, duration_min: 30, location_ids: [own("booking_location_id")] }, { out: "approval_created", note: "a new visible service is a person's decision" }),
  "bookings.staff.upsert": null,   // input exists in inputs.json; only the bulk template is derived
  "bookings.start": D({ id: own("booking_checked_in") }, { consumes: ["booking_checked_in"] }),

  "business.profile.update": D({ numerals: "latin" }, { out: "allowed", note: "numerals are not contact details, brand, name or legal identity", alt: { numerals: "arab" } }),
  "calendar.events.create": D({ name: { en: "Acceptance event {{run}}", ar: "حدث القبول {{run}}" }, recurrence: { type: "once", starts_on: "{{in30}}", ends_on: "{{in30}}" } }),
  "calendar.events.delete": D({ id: own("calendar_event_id") }, { consumes: ["calendar_event_id"] }),
  "calendar.preferences.set": D({ countries: ["BH"] }, { out: "allowed", note: "max_discount_pct would need a person; countries do not", alt: { countries: ["SA"] } }),
  "campaigns.cancel": P({ id: own("campaign_id"), reason: "Acceptance cancel {{run}}" }, { out: "approval_created" }),
  "campaigns.create": D({ title: "Acceptance campaign {{run}}" }),
  "campaigns.opportunities.convert": { in: {}, blocked: { kind: "fixture_seam", reason: "opportunities are produced by a background job from the campaign packs; there is no write capability to create one on a synthetic business" } },
  "campaigns.preview_link": D({ id: own("campaign_id") }, { db: { mode: "own_may_change", note: "a preview link may be a signed URL with no stored row" } }),
  "campaigns.retry": P({ id: own("campaign_id") }, { out: "approval_created" }),
  "campaigns.schedule": P({ id: own("campaign_id"), if_revision: 1 }),
  "campaigns.update": D({ id: own("campaign_id"), if_revision: 1, title: "Acceptance campaign renamed {{run}}" }, { consumes: ["campaign_id"] }),
  "catalog.variants.delete": P({ id: own("variant_id") }),
  "checkout.settings.set": P({ guest_checkout: false }),
  "customers.notes.update": D({ customer_id: own("customer_id"), notes: "Acceptance note {{run}}" }),
  "customers.relationship.set": P({ customer_id: own("customer_id"), status: "blocked", reason: "customer_request" }),
  "delivery.options.delete": P({ id: own("delivery_option_id") }, { out: "approval_created", note: "removing a paid option while a cheaper one stays is gated" }),
  "delivery.options.update": P({ id: own("delivery_option_id"), amount: 3 }, { out: "approval_created", note: "a fee change is gated" }),
  "devices.config.update": { in: {}, blocked: { kind: "fixture_seam", reason: "needs a registered vending device (module devices.vending); there is no device fixture and creating one is a platform operation" } },
  "domains.check": { in: {}, blocked: NO_NET("a domain check queries DNS and the domain provider") },

  // finance proposals (approval created, nothing executed)
  "finance.assets.acquire": P({ category: "equipment", cost: "100.000", useful_life_months: 36 }),
  "finance.bank.allocate": P({ line_id: "bnk_line_{{run}}", items: [{ event_id: "ord_{{run}}:invoiced", amount: "10.000" }] }),
  "finance.bank.allocation.correct": P({ allocation_id: "alc_0123456789abcdef01234567", items: [{ event_id: "ord_{{run}}:invoiced", amount: "10.000" }], reason: "Acceptance correction {{run}}" }),
  "finance.bank.clear": P({ date: "{{today}}", items: ["ord_{{run}}:invoiced"] }, { alt: { date: "{{today}}", items: ["ord_{{run}}:cleared"] } }),
  "finance.bank_accounts.upsert": P({ code: "ACCB{{run}}", account_name: "Acceptance account {{run}}", bank_name: "Acceptance bank" }),
  "finance.bank_statements.import": P({ bank_account_code: "ACCB{{run}}", lines: [{ date: "{{today}}", description: "Acceptance line {{run}}", deposit: "10.000" }] }),
  "finance.budgets.set": P({ category: "rent", year: 2026, amount: "100.000" }, { alt: { category: "rent", year: 2026, amount: "200.000" } }),
  "finance.cost_centers.upsert": P({ code: "ACCCC{{run}}", name_en: "Acceptance centre {{run}}" }),
  "finance.departments.upsert": P({ code: "ACCDP{{run}}", name_en: "Acceptance department {{run}}" }),
  "finance.expenses.delete": P({ id: own("expense_id"), reason: "Acceptance delete {{run}}" }),
  "finance.expenses.update": P({ id: own("expense_id"), description: "Acceptance expense updated {{run}}" }),
  "finance.opening_receivables.import": P({ limit: 5 }, { alt: { limit: 6 } }),
  "finance.purchase_orders.cancel": P({ po_id: "po_{{run}}" }, { alt: { po_id: "po_{{run}}2" } }),
  "finance.purchase_orders.create": P({ supplier_id: "sup_{{run}}", lines: [{ sku: own("sku"), qty: "5", price: "2.500" }] }),
  "finance.purchase_orders.open": P({ po_id: "po_{{run}}" }, { alt: { po_id: "po_{{run}}2" } }),
  "finance.purchase_orders.receive": P({ po_id: "po_{{run}}", received_at: "{{today}}", lines: [{ sku: own("sku"), quantity: "5" }] }),
  "finance.purchase_orders.update": P({ po_id: "po_{{run}}", supplier_name: "Acceptance supplier {{run}}" }),
  "finance.purchases.advance": P({ supplier_id: "sup_{{run}}", amount: "10.000" }, { alt: { date: "{{today}}", supplier_id: "sup_{{run}}", amount: "20.000" } }),
  "finance.purchases.advance_allocate": P({ advance_event_id: "pur_adv{{run}}:paid", purchase_event_id: "pur_{{run}}:invoiced", amount: "5.000" }, { alt: { date: "{{today}}", advance_event_id: "pur_adv{{run}}:paid", purchase_event_id: "pur_{{run}}:invoiced", amount: "6.000" } }),
  "finance.purchases.invoice": P({ supplier_id: "sup_{{run}}", bill_no: "BILL-{{run}}", lines: [{ sku: own("sku"), qty: "5", price: "2.500" }] }),
  "finance.purchases.refund": P({ purchase_return_event_id: "ret_{{run}}:returned", amount: "5.000" }, { alt: { date: "{{today}}", purchase_return_event_id: "ret_{{run}}:returned", amount: "6.000" } }),
  "finance.purchases.return": P({ purchase_event_id: "pur_{{run}}:invoiced", lines: [{ sku: own("sku"), qty: "1" }] }),
  "finance.quotations.convert": P({ id: own("quotation_id"), order_id: own("order_id") }, { out: "approval_created", note: "converting commits the business to the customer" }),
  "finance.quotations.save": D({ valid_until: "{{in30}}", lines: [{ description: "Acceptance line {{run}}", qty: 1, price: 10 }], notes: "Acceptance quotation {{run}}" }),
  "finance.quotations.send": P({ id: own("quotation_id") }, { out: "approval_created", note: "sending releases prices to a customer" }),
  "finance.vat.record_payment": P({ direction: "pay", amount: "10.000", period_start: "{{today}}", period_end: "{{today}}", return_reference: "VAT-{{run}}" }),

  "locations.address.set": D({ location_id: own("location_id"), address: { country_code: "BH", area: "Manama", block: "304", road: "10", building: "12" } }),
  "marketplace.vendors.set_status": { in: {}, blocked: NO_MKT },
  "media.delete": { in: {}, blocked: { kind: "fixture_seam", reason: "needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA" } },
  "media.crop": { in: {}, blocked: { kind: "fixture_seam", reason: "needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA" } },
  "media.import_attachment": { in: {}, blocked: NO_NET("importing a chat file makes the server fetch its download link") },
  "media.import_url": { in: {}, blocked: NO_NET("importing a URL makes the server fetch it") },
  "media.replace_in_draft": { in: {}, blocked: { kind: "fixture_seam", reason: "needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA" } },
  "media.update": { in: {}, blocked: { kind: "fixture_seam", reason: "needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA" } },
  "media.upload_url.create": { in: {}, blocked: NO_NET("creating an upload URL needs the object-storage provider") },

  // memory (business_workspace)
  "memory.assignments.save": D({ title: "Acceptance assignment {{run}}", executor: "assistant" }),
  "memory.decisions.decide": P({ id: own("decision_id"), outcome: "decided" }, { out: "approval_created" }),
  "memory.decisions.propose": null,
  "memory.entries.archive": D({ id: own("memory_entry_id"), if_version: 1, reason: "Acceptance archive {{run}}" }, { consumes: ["memory_entry_id"] }),
  "memory.entries.confirm": P({ id: own("memory_entry_id") }, { out: "approval_created" }),
  "memory.entries.write": null,
  "memory.handoff.write": D({ summary: "Acceptance handoff {{run}}" }),
  "memory.objectives.save": D({ title: "Acceptance objective {{run}}" }),
  "memory.objectives.set_status": P({ id: own("objective_id"), status: "abandoned" }, { out: "approval_created" }),
  "memory.plans.decide": P({ id: own("plan_id"), outcome: "approve" }, { out: "approval_created" }),
  "memory.plans.save": D({ title: "Acceptance plan {{run}}", kind: "plan" }),
  "memory.policies.decide": P({ id: own("policy_id"), if_version: 1, outcome: "activate" }, { out: "approval_created" }),
  "memory.policies.save": D({ title: "Acceptance policy {{run}}", statement: "Acceptance policy statement {{run}}", rule_type: "max_discount_percent", params: { percent: 10 }, enforcement: "warn" }),
  "memory.recommendations.propose": D({ title: "Acceptance recommendation {{run}}", body: "Acceptance recommendation body {{run}}", evidence: [{ source: "acceptance", summary: "Acceptance evidence {{run}}" }] }),
  "memory.recommendations.respond": P({ id: own("recommendation_id"), outcome: "accept" }, { out: "approval_created" }),
  "memory.reviews.complete": P({ id: own("review_id"), notes: "Acceptance review {{run}}" }, { out: "approval_created" }),
  "memory.reviews.prepare": D({ cadence: "on_demand" }, { alt: { cadence: "weekly" } }),
  "memory.settings.set": P({ review_cadence: "monthly" }, { out: "approval_created", alt: { review_cadence: "weekly" } }),
  "office.assignment.report": D({ id: own("assignment_id"), event: "started" }),

  // orders
  "orders.create": null,
  "orders.customer_requests.decide": P({ order_id: own("order_id"), request_id: "creq_{{run}}", decision: "decline", reason: "Acceptance decline {{run}}" }),
  "orders.customer_requests.update": { in: {}, blocked: { kind: "fixture_seam", reason: "needs a customer-initiated return or cancel request, which only a storefront customer session can create; no storefront customer fixture exists on the synthetic businesses" } },
  "orders.delivery.mark_delivered": D({ order_id: own("order_shipped"), fulfillment_id: own("fulfillment_id") }, { consumes: ["order_shipped", "fulfillment_id"] }),
  "orders.fulfillment.create": D({ order_id: own("order_ready") }, { consumes: ["order_ready"] }),
  "orders.prepare": D({ order_id: own("order_accepted") }, { consumes: ["order_accepted"] }),
  "orders.ready": D({ order_id: own("order_prepared"), ready_for: "pickup" }, { consumes: ["order_prepared"] }),
  "orders.shipment.create": D({ order_id: own("order_fulfilled"), fulfillment_id: own("fulfillment_id"), tracking_number: "ACC{{run}}" }, { consumes: ["order_fulfilled", "fulfillment_id"] }),
  "participation.listings.submit": { in: {}, blocked: NO_MKT },
  "participation.listings.unpublish": { in: {}, blocked: NO_MKT },
  "payments.offline_methods.set": P({ methods: { cash_on_delivery: { enabled: true, offer_at_checkout: true } } }),
  "payments.capture_resolutions.propose": { in: {}, blocked: { kind: "fixture_seam", reason: "needs a payment capture whose outcome is unknown; only a failing payment provider produces one and there is no write capability that creates it on a synthetic business (covered by integration-tests/http/payment-capture-owner-rules.spec.ts)" } },
  "payments.paid_session.complete": P({ session_id: "ses_{{run}}" }, { alt: { session_id: "ses_{{run}}2" } }),
  "payments.refund_external_confirm": P({ record_id: own("record_id"), confirmation_note: "Acceptance confirmation {{run}}" }),
  "payments.refund_record_external": P({ order_id: own("order_id"), provider: "tap", provider_refund_reference: "re_{{run}}", amount: 1, currency_code: "bhd", confirmation_note: "Acceptance refund {{run}}" }),
  "promotions.set_status": P({ id: own("promotion_draft_id"), status: "active" }, { out: "approval_created", note: "activating a promotion is gated" }),
  "promotions.update": P({ id: own("promotion_id"), value: 5 }, { out: "approval_created", note: "an active promotion made larger is gated" }),
  "support.messages.send": D({ conversation_id: own("conversation_id"), text: "Acceptance internal note {{run}}", visibility: "internal" }),

  // website
  "website.design.update": { in: {}, blocked: { kind: "fixture_seam", reason: "needs the draft revision read from website.design.get at the time of the call, which the real-client fixtures do not record; Website Studio is off by default, so the local write sweep checks that it is refused" } },
  "website.editor.apply": { in: {}, blocked: { kind: "fixture_seam", reason: "needs the draft revision read from website.get at the time of the call, which the real-client fixtures do not record; Website Studio is off by default, so the local write sweep checks that it is refused" } },
  "website.apply_template": D({ motion: "subtle" }, { alt: { motion: "none" } }),
  "website.discard_draft": D({}, { noAlt: true, db: { mode: "own_may_change", note: "discarding when no draft differs from the published site changes nothing" } }),
  "website.media.assign": { in: {}, blocked: { kind: "fixture_seam", reason: "needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA" } },
  "website.preview_link": D({ theme_id: "acc-theme" }, { alt: { theme_id: "acc-theme-2" }, db: { mode: "own_may_change", note: "a preview link may be a signed URL with no stored row" } }),
  "website.republish": P({}, { noAlt: true }),
  "website.rollback": P({ version: 1 }, { alt: { version: 2 } }),
  "website.schedule.cancel": D({}, { noAlt: true, db: { mode: "own_may_change", note: "cancelling when nothing is scheduled changes nothing" } }),
  "website.schedule_publish": P({ run_at: "{{in30}}T10:00:00.000Z", if_revision: "1" }, { alt: { run_at: "{{in30}}T10:00:00.000Z", if_revision: "1", note: "Acceptance alt {{run}}" } }),
  "website.unpublish": P({}, { alt: { note: "Acceptance alt {{run}}" } }),
}
