# Living Workforce roadmap (Core)

Status: roadmap record, 2026-12-11, created by the catalogue reconciliation ([workforce-skill-catalogue-reconciliation.md](workforce-skill-catalogue-reconciliation.md)). Core at `fed8407ed3`.

What this is and is not:

- The 70 original catalogue skills are the permanent product roadmap (owner decision 2026-12-02). The owner's progress tracker is `delivery/SKILL-CATALOGUE.md` in sfoulad/sedra-internal-contracts. That tracker was last updated on 2026-12-02 and does not yet reflect the engine, the six specialist rounds or the reconciliation. It is not edited here (other repository); WFR-24 lists the update.
- Core had no workforce roadmap or backlog document in `foulad/docs`, so this file is new. The ids below (WFR-nn) are local to this file. They are not PMO tasks and nothing is created in PMO.
- Entries record a dependency and an owner team. They are not commitments, schedules or approvals. Prioritisation, paid services, live payments, customer messaging and any recurring activation need the owner's explicit approval first (cost control: no paid service, plan, real SMS or provider without owner approval).
- Entries WFR-01 to WFR-11 are genuinely unsupported (a dependency Core does not have). WFR-20 to WFR-24 are buildable now with existing capabilities.

Issue 39 means **sfoulad/sedra-internal-contracts#39** throughout.

## Unsupported capabilities

<a id="wfr-01"></a>
### WFR-01 Approved customer messaging channel

- Original ids: `marketing.abandoned_checkout@1`, `marketing.welcome_series@1`, `support.post_delivery_feedback@1` (unsupported); the customer-facing part of `marketing.winback@1`, `sales.pickup_ready@1` and `inventory.back_in_stock_waitlist@1` (see WFR-07).
- Missing dependency: a channel to message customers. Consent per business exists (`foulad_customer_relationship`, set by shoppers). The transactional email sender is inactive (`RESEND_API_KEY` and `SEDRA_EMAIL_FROM` not set, `environment-inventory.md`), production SMS is off, and no WhatsApp provider exists. Today every customer message is a draft inside a task the merchant sends themselves (`workforce-sales-intelligence.md`).
- Owner team: Core. Owner approval needed for provider and cost.
- Unblock: owner approves one provider and its spend; Core activates the channel behind the existing approval flow, separates transactional from marketing messages and honours opt-out; Apple needs no new screen (approvals and previews exist). Then the three skills can prepare messages for approval.
- Source: catalogue section 4 (re-checked 2026-12-11), `workforce-sales-intelligence.md`.

<a id="wfr-02"></a>
### WFR-02 Courier integration and tracking

- Original ids: `sales.courier_tracking@1`.
- Missing dependency: courier accounts (local Bahrain couriers), tracking numbers on fulfilments, signed webhooks. Only a courier-view location link exists (`address-intelligence.md`).
- Owner team: Core. Owner decision on couriers and contracts.
- Unblock: owner picks couriers; Core adds tracking data and webhooks; Apple shows tracking where a screen exists.

<a id="wfr-03"></a>
### WFR-03 Live payment failure events and settlements

- Original ids: `finance.payment_failure_alert@1`, `finance.settlement_monitor@1`.
- Missing dependency: live gateways are off (`SEDRA_LIVE_PAYMENTS_ENABLED` unset, `payments.md`), no gateway failure event is emitted, and there are no settlement or payout reports.
- Owner team: Core (Payments). Owner gate.
- Unblock: owner approves live BENEFIT and the live gate; Core emits failure events from gateway webhooks and ingests settlement data. Sandbox results come first.

<a id="wfr-04"></a>
### WFR-04 Feedback and review store

- Original ids: `support.negative_feedback_alert@1`; with WFR-01 also `support.post_delivery_feedback@1`.
- Missing dependency: records of customer feedback or reviews with a rating (the capability matrix lists storefront reviews as "Planned").
- Owner team: Core and storefront; Apple for screens. Owner decision on whether Sedra hosts public reviews.
- Unblock: owner decision, then records and a rating event Maryam can read.

<a id="wfr-05"></a>
### WFR-05 Purchase orders and supplier mapping (ERP)

- Original ids: the unsupported remainder of `inventory.purchase_order_draft@1` (partial today: an editable draft purchase list inside a task, labelled not a purchase order); item-level supplier lateness for `inventory.supplier_lateness`.
- Missing dependency: the ERP request A on issue 39, comment 7614722504 (2026-12-11): `purchase_order.create` (always draft), `get` and list by status with received quantities, `update` (draft) and `cancel`, `receive` with a goods-receipt date, and item-to-supplier mapping with last purchase price; plus whether lines expose an `item_ref` that maps to the Sedra SKU. Also Ali contract section 5, items 1 to 4.
- State: ERP's earlier reply (comment 7600508408) says purchase orders exist (`purchase_order.issued`; `purchase.invoiced` accepts `purchase_order_event_id`) but has not answered request A. The last comment (Guardian, 7614740553) records no reachable ERP session and no ETA.
- Owner team: ERP team first; then Core wraps each call in an approval-gated, idempotent, tenant-scoped capability; Apple shows the prepared order (it already renders `data.purchase_draft`).
- Unblock: ERP replies per item (supported yes, no or later; response shape; date). Core adds names only after ERP confirms.

<a id="wfr-06"></a>
### WFR-06 ERP finance report contracts

- Original ids: no original id is fully blocked; this upgrades `finance.month_end_pack@1` (closed-period read-back) and the Zain round 3 skills.
- Missing dependency (issue 39, comments 7603281029 and 7614722504 section B): `vat_return` NBR line breakdown with reconciliation, `closed_periods`, credit and debit note flags and supplier prepayments (`unapplied_advance`), depreciation schedule fields, `data_integrity`, balance-sheet current and non-current classification, `monthly_expenses`, and confirmation of personal and business party ordering and the 15-digit VAT registration rule (needed before `SEDRA_ERP_BUSINESS_PARTY` can be enabled).
- Owner team: ERP team, then Core adds the report names to its enum.
- Unblock: ERP confirms each contract and its deployment. Until then each skill says "not available", never zero, and `already_closed` stays unreachable.

<a id="wfr-07"></a>
### WFR-07 Back-in-stock waitlist data

- Original ids: `inventory.back_in_stock_waitlist@1`.
- Missing dependency: waitlist records from the storefront ("notify me") and, to send, WFR-01. Ali contract: not built.
- Owner team: Core and storefront. Product decision on the data; owner approval on the channel.

<a id="wfr-08"></a>
### WFR-08 Stock-adjustment history and reservation release

- Original ids: `inventory.count_discrepancy@1` (unsupported); the prepared step of `inventory.stale_reservations@1` (covered as a task).
- Missing dependency (Ali contract section 5, item 5): a structured adjustment history (which variant, who, how much; the audit log does not record the item) and a capability to release a reservation.
- Owner team: Core. No owner gate beyond the sensitive-action approval for the release capability.

<a id="wfr-09"></a>
### WFR-09 Promotion start and end dates

- Original ids: the "ending" part of `marketing.promotion_watch@1` (partial: unused active codes only).
- Missing dependency: `promotions.list` has no start or end dates (Noor contract, "Core gaps").
- Owner team: Core. Additive fields.

<a id="wfr-10"></a>
### WFR-10 Cost of goods without a ledger

- Original ids: `finance.product_profitability@1` (partial today through `sales.discount_impact` and `inventory.supplier_cost_trend`).
- Missing dependency: Core stores no cost of goods per variant. Margin comes from ERP `product_profitability`, which needs an active ledger, and real-merchant accounting activation is off (owner gate).
- Owner team: Owner, Core, ERP.
- Unblock: the owner activates accounting for real merchants, or decides that Core stores a variant cost with history.

<a id="wfr-11"></a>
### WFR-11 Helpdesk response fields and ERP dispute and refund status

- Original ids: accuracy of `support.response_sla@1` (covered by parameters); no id blocked.
- Missing dependency: `due_at` and `breached` on conversations stay reserved (helpdesk contract); ERP dispute and refund status per invoice (Maryam contract section 6; ERP replied it waits for a later round). It is not yet part of Core's formal ERP request on issue 39.
- Owner team: Core (helpdesk fields), ERP (invoice status view). Raise the ERP view in the next request to ERP.

## Buildable now (no missing dependency)

<a id="wfr-20"></a>
### WFR-20 Zain: finance skills not built or partial

- `finance.offline_payment_confirmation@1` (P0, not built; `payments.records.list`, `payments.confirm` with approval), `finance.marketplace_commission_check@1` (not built; `marketplace.payouts.summary`, `finance.marketplace`), `finance.refund_review@1`, `finance.refund_rate_watch@1`, `finance.discount_control@1` (policy check) and `finance.daily_reconciliation@1` (decide whether Core also gets a skill; today on-device only over `finance.reconciliation`).
- Dependencies: none. A person always runs payment confirmation and refunds.

<a id="wfr-21"></a>
### WFR-21 Noor: marketing skills not built or partial

- `marketing.customer_segments@1` (P1; business-private segment storage), `marketing.consent_hygiene@1` (P1; consent fields), `marketing.promotion_report@1` (on-device today; `promotions.performance`), `marketing.product_description_draft@1` (the AI draft stays optional and off by default).
- Dependencies: none for the deterministic parts.

<a id="wfr-22"></a>
### WFR-22 Maryam: support skills not built or partial

- `support.data_request@1` (P1, not built), `support.return_received@1`, `support.delivery_issue@1`, `support.enquiry_inbox@1` routing, `support.reply_drafts@1`, `support.claim_exchange_followup@1` (exchange handling). The helpdesk, the customer-request capabilities and the refund approval path all exist.
- Dependencies: none for the deterministic parts. Sending stays a person's act.

<a id="wfr-23"></a>
### WFR-23 Khalid: weekly review as a proactive Core skill

- `manager.weekly_review@1` is on-device only. Core has `memory.reviews.*` and `reports.sales_summary`. Decide whether the weekly review should also run proactively in Core, and its relation to the monthly `manager.strategic_insights`.

<a id="wfr-24"></a>
### WFR-24 Housekeeping

- Declare the original ids in `covers` where a skill delivers them (for example `marketing.website_draft_review` for `marketing.website_change_review@1`, `support.repeat_contact` for `support.repeat_issue_customer@1`, `support.unanswered_conversations` and `support.service_quality` for `support.response_sla@1`), so `workforce.skills.list` reflects reality. A code change; not made by the reconciliation.
- Update the owner's tracker `delivery/SKILL-CATALOGUE.md` (sfoulad/sedra-internal-contracts) from the statuses in the reconciliation. It still shows most proactive rows as "No" and the support rows as blocked by "no support inbox".
- Correct the sentence in `contracts/workforce-support-maryam.md` section 6 that says the original catalogue is not stored: it is on `origin/docs/living-workforce-proposal`.
