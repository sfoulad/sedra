# Living Workforce: original skill catalogue reconciled with the implemented catalogue

Status: reconciliation, documentation only (2026-12-11). Core at `fed8407ed3` (`origin/foulad/main`, 76 registered skills, production deployment 4ba6c7ad per issue 39). Roadmap entries are in [roadmap-workforce.md](roadmap-workforce.md). No code, contract or endpoint changes.

## 1. Method and sources

### What "Apple's original catalogue" is

Two lists exist and this document reconciles both.

1. **The 70-skill catalogue (the permanent product roadmap).** Written by Core as `foulad/docs/proposals/living-workforce-skill-catalogue.md` (sfoulad/sedra PR 47), reviewed by Apple (sedra-ios `docs/LIVING_WORKFORCE_PROPOSAL.md` section 9, "review of 47's catalogue", at catalogue commit `7756cf1`), and made the permanent roadmap by owner decision on 2026-12-02. It is not in `foulad/main`. It lives on branch `origin/docs/living-workforce-proposal` (head `98b0ca0b3d`, file last changed in `9c26706d35`). The 70 ids are identical at `7756cf1` and at the branch head (checked by diffing the id lists). Ids carry a major version (`@1`). Core's `covers` field and `workforce.skills.list` use these ids.
2. **Apple's on-device list: 15 ids.** `SedraApp/Sources/Office/Workforce/SpecialistSkill.swift` in the read-only sedra-ios repo (`be9c3a5`, file last changed `be9c3a5678`, 2026-12-06): `manager.daily_briefing`, `manager.weekly_review`, `manager.approval_backlog`, `manager.setup_readiness`, `sales.preparation_deadline`, `sales.delivery_confirmation`, `finance.unpaid_followup`, `finance.daily_reconciliation`, `finance.month_end_pack`, `inventory.low_stock_watch`, `inventory.replenishment_report`, `marketing.promotion_report`, `marketing.product_description_draft`, `marketing.website_change_review`, `marketing.campaign_brief`. All 15 are also among the 70 (unversioned there). These are the "local AI and voice" candidates Apple picked from the 70. Each is a deterministic function of Core reads with optional on-device wording; Core stays authoritative and the skill never acts.

Apple's comment on sfoulad/sedra-internal-contracts#39 (7614701958) listed only 11 of the 15 (it omitted the four manager ids) and asked Core to confirm renames. Section 5 answers it. `finance.unpaid_order_followup@3` in the proposal is an illustrative id in the registry example, not a catalogue skill, and is not counted.

### How each id was classified

- Core's registry: 76 skills from `apps/backend/src/lib/foulad/workforce/skills/*.ts` at `fed8407ed3` (the `key`, `specialist`, `kind`, `schedule` and `covers` of each; the dump matches the source exactly).
- Core's contracts: `docs/living-workforce-engine.md`, `docs/contracts/workforce-*.md` (Khalid, Sara, Zain, Ali, Maryam, Noor, prepared actions, ERP coverage), `docs/contracts/helpdesk.md`, `docs/payments.md`, `docs/capability-matrix.md`, `docs/environment-inventory.md`.
- Issue 39 (**sfoulad/sedra-internal-contracts#39**; other repositories have an unrelated issue 39): ERP reply 7600508408, Core to ERP requests 7603281029 (Zain round 3) and 7614722504 (purchase orders and financial reports), consolidated report 7614683464, Apple's check 7614701958, Guardian acknowledgement 7614740553.
- The owner's tracker `delivery/SKILL-CATALOGUE.md` in sfoulad/sedra-internal-contracts (last commit `e3260974`, 2026-12-02). It is stale for this purpose (it predates the engine, the six specialist rounds, the helpdesk and the ERP reports) and was only read, not edited.
- Each "unsupported" claim was re-checked at `fed8407ed3`, not carried forward from the 2026-11-30 gap analysis (section 4 of the catalogue), because the helpdesk, finance reports and ERP purchasing have shipped since.

`declared` means the id appears in a registered skill's `covers`; `assessed` means it does not, and the status comes from reading the contracts and each candidate skill's header. A `covers` entry is a claim, not a status: `sales.pickup_ready` declares its id but is staff-side only, and `inventory.replenishment_plan` declares `inventory.purchase_order_draft@1` but produces a purchase list, not a purchase order. Those are marked partial. Names were not accepted as renames by similarity.

### Status vocabulary

| Status | Meaning |
|---|---|
| covered | A Core skill delivers the original outcome (including renamed or consolidated skills). |
| partial | Part of the outcome is delivered. The reason names the missing part. |
| on-device only | Apple implements it; Core supplies the data through existing capabilities and has no skill. |
| not built | Core has what it needs (capabilities and data), but no skill exists. Buildable now. |
| unsupported | A dependency Core does not have blocks it: a channel, data, an integration, an owner gate or a missing capability. |

No id is retired. By the owner decision of 2026-12-02 the 70 stay the roadmap; renames are recorded as covered with the new key.

### Specialist identity

The catalogue headings read "Maryam (marketing)" and "Noor (support)". Current identity (`docs/specialist-identity.md`, Apple's proposal section 9, every Core contract) is the reverse: Noor is marketing, Maryam is support. This document uses the area prefix of the id (`marketing.*`, `support.*`) and the current names. The Maryam contract says "the original catalogue for Maryam is not stored in this repository". It is stored on the branch named above; its support section is `support.*` (11 ids).

## 2. Counts

| | Count |
|---|---|
| Original catalogue ids (Apple-reviewed, permanent roadmap) | 70 |
| covered | 36 |
| partial | 17 |
| on-device only | 3 |
| not built (buildable now) | 5 |
| unsupported | 9 |
| Retired | 0 |
| Apple on-device ids (all within the 70) | 15 |
| Registered Core skills | 76 |
| Core skills declaring at least one catalogue id | 30 (they declare 35 distinct catalogue ids) |
| Core skills declaring no catalogue id ("additions" before assessment) | 46 |
| of which deliver an original outcome by assessment | 18 |
| genuine additions after assessment | 28 |

Declared coverage alone shows 35 of 70 ids; assessment of the other 35 moves the totals to the figures above (the status counts sum to 70).

## 3. Every original catalogue id

### Khalid (manager): 12 ids (11 covered, 1 on-device only)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `manager.daily_briefing@1` | yes | `manager.daily_briefing` | covered | declared | Sales-drop flag, approvals digest and failed checks are folded in. |  |
| `manager.weekly_review@1` | yes | none (monthly: manager.strategic_insights) | on-device only | assessed | Apple's weekly review reads Core reports. Core has the review capabilities (`memory.reviews.*`) and a monthly skill, but no weekly proactive skill. | [WFR-23](roadmap-workforce.md#wfr-23) |
| `manager.approval_expiry_watch@1` |  | `manager.approvals_watch` | covered | declared | Consolidated with the backlog digest into one skill. |  |
| `manager.approval_backlog@1` | yes | `manager.approvals_watch`, `manager.daily_briefing` | covered | declared | Digest line in the briefing, alerts in the watch. |  |
| `manager.workforce_health@1` |  | `manager.team_watch`, `manager.daily_briefing` | covered | declared | Blocked and overdue work, specialists missing a target; failed checks in the briefing. |  |
| `manager.objective_pace_watch@1` |  | `manager.objective_pace_watch` | covered | declared |  |  |
| `manager.sales_anomaly_watch@1` |  | `manager.sales_anomaly_watch`, `manager.daily_briefing` | covered | declared |  |  |
| `manager.large_order_review@1` |  | `manager.large_order_review` | covered | declared | Alert only; the catalogue's fulfilment hold is not built (no hold state in Medusa). |  |
| `manager.setup_readiness@1` | yes | `manager.setup_readiness` | covered | declared | Plus accounting readiness. |  |
| `manager.policy_guard@1` |  | `manager.policy_guard` | covered | declared | Advisory only. |  |
| `manager.handoff_coordinator@1` |  | `manager.team_watch` | covered | declared | Coordination of blocked and overdue work; no dependency-trigger hand-offs between specialists. |  |
| `manager.strategic_insights@1` |  | `manager.strategic_insights` | covered | declared | Deterministic pack; the optional AI sentence is off by default and untested against the real provider by design. |  |

### Sara (sales): 12 ids (9 covered, 2 partial, 1 unsupported)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `sales.new_order_check@1` |  | `sales.new_order_check` | covered | declared |  |  |
| `sales.preparation_deadline@1` | yes | `sales.preparation_watch` | covered | declared | Renamed. Apple's on-device skill lists orders in preparation by age because it has no per-order deadline. |  |
| `sales.fulfilment_backlog@1` |  | `sales.preparation_watch` (overdue part), `manager.daily_briefing`, `inventory.fulfilment_backlog` | partial | declared | Core alerts on overdue preparation and gives a weekly ageing digest. No per-order backlog list skill. |  |
| `sales.delivery_confirmation@1` | yes | `sales.delivery_confirmation` | covered | declared |  |  |
| `sales.courier_tracking@1` |  | none | unsupported | assessed | No courier integration, tracking numbers or webhooks (a courier-view location link exists, not tracking). | [WFR-02](roadmap-workforce.md#wfr-02) |
| `sales.pickup_ready@1` |  | `sales.pickup_ready` | partial | declared | Staff side only (mark ready, uncollected task with a draft). The customer notice needs an approved channel. | [WFR-01](roadmap-workforce.md#wfr-01) |
| `sales.booking_reminders@1` |  | `sales.booking_reminders` | covered | declared |  |  |
| `sales.order_exception_watch@1` |  | `sales.order_exception_watch` | covered | declared | Also lists open return requests (task only). |  |
| `sales.cancellation_request@1` |  | `sales.cancellation_request` | covered | declared |  |  |
| `sales.booking_no_show@1` |  | `sales.booking_no_show` | covered | declared |  |  |
| `sales.vendor_fulfilment_sla@1` |  | `sales.vendor_fulfilment_sla` | covered | declared |  |  |
| `sales.daily_demand_outlook@1` |  | `sales.daily_demand_outlook` | covered | declared | Statistics table; no model narrative in Core. |  |

### Zain (finance): 12 ids (2 covered, 2 not built, 1 on-device only, 5 partial, 2 unsupported)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `finance.unpaid_followup@1` | yes | `finance.unpaid_followup` | covered | declared | Customer reminders are not sent (no channel); a collect-and-record task is prepared. |  |
| `finance.offline_payment_confirmation@1` |  | none | not built | assessed | Capabilities exist (`payments.records.list`, `payments.confirm`, approval). No skill reads them. Original priority P0. | [WFR-20](roadmap-workforce.md#wfr-20) |
| `finance.daily_reconciliation@1` | yes | none (not finance.bank_reconciliation_gap) | on-device only | assessed | `finance.bank_reconciliation_gap` is uncleared bank-statement items, a different outcome. The daily payment reconciliation is Apple's on-device skill over `finance.reconciliation`, `finance.transactions`, `finance.offline_summary`. | [WFR-20](roadmap-workforce.md#wfr-20) |
| `finance.refund_review@1` |  | `support.return_refund_backlog` | partial | assessed | Refund approval is prepared for an accepted return only. No general refund review across orders. | [WFR-20](roadmap-workforce.md#wfr-20) |
| `finance.payment_failure_alert@1` |  | none | unsupported | assessed | Live payments are off (`SEDRA_LIVE_PAYMENTS_ENABLED` unset, owner gate) and no failure event is emitted. | [WFR-03](roadmap-workforce.md#wfr-03) |
| `finance.settlement_monitor@1` |  | none | unsupported | assessed | Live payments off; no payout or settlement data. | [WFR-03](roadmap-workforce.md#wfr-03) |
| `finance.cod_collection@1` |  | `finance.unpaid_followup` | covered | declared |  |  |
| `finance.refund_rate_watch@1` |  | `manager.financial_health_watch` | partial | assessed | The high-refund-share check lives in Khalid's financial health watch, not a Zain skill. | [WFR-20](roadmap-workforce.md#wfr-20) |
| `finance.discount_control@1` |  | `sales.discount_impact` | partial | assessed | Discount share and low-margin products. No per-order check against the business's discount policy. | [WFR-20](roadmap-workforce.md#wfr-20) |
| `finance.month_end_pack@1` | yes | `finance.month_end_close`, `finance.monthly_briefing` | partial | assessed | Core gives a close-readiness checklist and a ledger briefing. The sales-figures pack per currency is Apple's on-device month-end report. A closed-period read-back needs ERP. | [WFR-06](roadmap-workforce.md#wfr-06) |
| `finance.product_profitability@1` |  | `sales.discount_impact` (low margin), `inventory.supplier_cost_trend` | partial | assessed | Margin comes from ERP `product_profitability` and so only for a business with an active ledger. Core stores no cost of goods. No dedicated skill. | [WFR-10](roadmap-workforce.md#wfr-10) |
| `finance.marketplace_commission_check@1` |  | none | not built | assessed | Capabilities exist (`marketplace.payouts.summary`, `finance.marketplace`). No skill reads them. | [WFR-20](roadmap-workforce.md#wfr-20) |

### Ali (inventory): 12 ids (9 covered, 1 partial, 2 unsupported)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `inventory.low_stock_watch@1` | yes | `inventory.stock_watch`, `inventory.stockout_risk` | covered | declared | Deterministic only; the optional Arabic normalisation and narrative are Apple on-device. |  |
| `inventory.stockout_alert@1` |  | `inventory.stock_watch` | covered | declared |  |  |
| `inventory.reorder_points@1` |  | `inventory.reorder_points` | covered | declared |  |  |
| `inventory.replenishment_report@1` | yes | `inventory.replenishment_plan` | covered | declared |  |  |
| `inventory.purchase_order_draft@1` |  | `inventory.replenishment_plan` | partial | declared | A draft purchase list inside an editable task, labelled not a purchase order. No purchase-order capability in Core; ERP contract requested. | [WFR-05](roadmap-workforce.md#wfr-05) |
| `inventory.oversell_guard@1` |  | `inventory.oversell_guard` | covered | declared |  |  |
| `inventory.stale_reservations@1` |  | `inventory.stale_reservations` | covered | declared | No capability to release a reservation, so the prepared step is a task. | [WFR-08](roadmap-workforce.md#wfr-08) |
| `inventory.dead_stock@1` |  | `inventory.dead_stock` | covered | declared |  |  |
| `inventory.location_balancing@1` |  | `inventory.location_balancing` | covered | declared |  |  |
| `inventory.back_in_stock_waitlist@1` |  | none | unsupported | assessed | No waitlist records (no storefront notify-me) and no approved customer channel. | [WFR-07](roadmap-workforce.md#wfr-07) |
| `inventory.hide_out_of_stock@1` |  | `inventory.hide_out_of_stock` | covered | declared |  |  |
| `inventory.count_discrepancy@1` |  | none | unsupported | assessed | The stock-adjustment audit does not record which item an adjustment touched. | [WFR-08](roadmap-workforce.md#wfr-08) |

### Noor (marketing): 11 ids (2 covered, 2 not built, 1 on-device only, 4 partial, 2 unsupported)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `marketing.abandoned_checkout@1` |  | none | unsupported | assessed | No approved customer messaging channel (email sender inactive, SMS off). Consent records exist. | [WFR-01](roadmap-workforce.md#wfr-01) |
| `marketing.welcome_series@1` |  | none | unsupported | assessed | No approved customer messaging channel. | [WFR-01](roadmap-workforce.md#wfr-01) |
| `marketing.winback@1` |  | `sales.customer_opportunities` | partial | assessed | Finds lapsed good customers and prepares an internal follow-up task with a draft. Sending to customers needs a channel. | [WFR-01](roadmap-workforce.md#wfr-01) |
| `marketing.customer_segments@1` |  | none | not built | assessed | No dependency; needs business-private segment storage. Original priority P1. | [WFR-21](roadmap-workforce.md#wfr-21) |
| `marketing.promotion_report@1` | yes | none (marketing.promotion_performance is a different outcome) | on-device only | assessed | Apple's on-device report reads `promotions.performance`. Core's skill flags unused active codes only. | [WFR-21](roadmap-workforce.md#wfr-21) |
| `marketing.promotion_watch@1` |  | `marketing.promotion_performance` | partial | assessed | Unused active codes only. Expiring promotions are not covered: `promotions.list` has no start or end dates. | [WFR-09](roadmap-workforce.md#wfr-09) |
| `marketing.product_content_check@1` |  | `marketing.product_content_check` | covered | declared |  |  |
| `marketing.product_description_draft@1` | yes | `marketing.product_content_check` | partial | assessed | Deterministic suggestions from recorded data, validated, with prepared update. The AI draft is Apple on-device. | [WFR-21](roadmap-workforce.md#wfr-21) |
| `marketing.website_change_review@1` | yes | `marketing.website_draft_review` | covered | assessed | Renamed. Declares its own id, not the catalogue id. | [WFR-24](roadmap-workforce.md#wfr-24) |
| `marketing.campaign_brief@1` | yes | `marketing.seasonal_campaign_preview` | partial | assessed | Prepares a draft campaign pack and announcement for a seasonal moment. The sales-data brief text is Apple on-device. |  |
| `marketing.consent_hygiene@1` |  | none | not built | assessed | Consent fields exist. No skill reads them. Original priority P1. | [WFR-21](roadmap-workforce.md#wfr-21) |

### Maryam (support): 11 ids (3 covered, 1 not built, 5 partial, 2 unsupported)

| Catalogue id | Apple on-device | Core skill key(s) | Status | Basis | Reason or gap | Roadmap |
|---|---|---|---|---|---|---|
| `support.return_request@1` |  | `sales.order_exception_watch`, `support.return_refund_backlog` | covered | assessed | Announced by Sara, aged requests picked up by Maryam. The customer-request notification already existed (D1). |  |
| `support.return_received@1` |  | `support.return_refund_backlog` | partial | assessed | Prepares the decision, the refund approval for an accepted return and closing the request. No goods-received step. | [WFR-22](roadmap-workforce.md#wfr-22) |
| `support.delivery_issue@1` |  | `sales.delivery_confirmation`, `inventory.fulfilment_backlog`, `support.complaint_patterns` | partial | assessed | Shipped-not-delivered and late-delivery complaint patterns. No per-customer delivery-issue skill. | [WFR-22](roadmap-workforce.md#wfr-22) |
| `support.enquiry_inbox@1` |  | `support.unanswered_conversations`, `support.escalation_candidates` | partial | assessed | The helpdesk now exists (`support.conversations.*`). Core flags and prepares take-over and escalation. No automatic routing. | [WFR-22](roadmap-workforce.md#wfr-22) |
| `support.reply_drafts@1` |  | `support.unanswered_conversations`, `support.unresolved_ageing`, `support.resolution_ready` | partial | assessed | Deterministic reply templates prepared for a person to edit and send. The AI drafts belong to the helpdesk triage (`support.drafts.*`), not to a workforce skill. | [WFR-22](roadmap-workforce.md#wfr-22) |
| `support.response_sla@1` |  | `support.unanswered_conversations`, `support.service_quality` | covered | assessed | Targets are skill parameters. `due_at` and `breached` on conversations stay reserved. | [WFR-11](roadmap-workforce.md#wfr-11) |
| `support.post_delivery_feedback@1` |  | none | unsupported | assessed | No approved customer channel and no feedback or review store. | [WFR-01](roadmap-workforce.md#wfr-01) |
| `support.negative_feedback_alert@1` |  | none | unsupported | assessed | No feedback or review store. | [WFR-04](roadmap-workforce.md#wfr-04) |
| `support.repeat_issue_customer@1` |  | `support.repeat_contact` | covered | assessed | Renamed. Customer and order level; prepares a task. |  |
| `support.data_request@1` |  | none | not built | assessed | Customer-relationship status and export exist. No skill. Original priority P1. | [WFR-22](roadmap-workforce.md#wfr-22) |
| `support.claim_exchange_followup@1` |  | `support.return_refund_backlog` | partial | assessed | Return and refund claims only. No exchange handling. | [WFR-22](roadmap-workforce.md#wfr-22) |


## 4. Notes on the table

- Priorities: of the 12 P0 outcomes, 10 are covered. `finance.offline_payment_confirmation` is not built and `finance.daily_reconciliation` is on-device only. Three P1 outcomes are not built (`marketing.customer_segments`, `marketing.consent_hygiene`, `support.data_request`). These are recorded as buildable backlog (WFR-20 to WFR-22), not as unsupported.
- Where the original was a hybrid or AI skill (`low_stock_watch`, `daily_demand_outlook`, `strategic_insights`, `campaign_brief`, `product_description_draft`) Core delivers the deterministic path. No model call exists in Core's default paths; the optional AI steps stay off by default.
- On-device ids marked "covered" are covered in Core as well; Apple's version is the local and voice experience of the same capability, not a duplicate to remove.

## 5. Answer to Apple's rename questions (issue 39, comment 7614701958)

Apple routes by the `skill_key` carried in the notification, so none of these needs an app change. Confirmed mapping:

| Apple id | Apple's proposed Core key | Answer |
|---|---|---|
| `sales.preparation_deadline` | `sales.preparation_watch` | Yes (renamed, same outcome). |
| `finance.daily_reconciliation` | `finance.bank_reconciliation_gap` | No. That skill finds uncleared bank-statement items. There is no Core daily payment reconciliation skill; it stays on-device over `finance.reconciliation`. |
| `finance.month_end_pack` | `finance.month_end_close` | Partly. Core gives the close-readiness checklist (and `finance.monthly_briefing`); the per-currency sales pack stays on-device. |
| `inventory.low_stock_watch` | `inventory.stock_watch`, `inventory.stockout_risk` | Yes. |
| `inventory.replenishment_report` | `inventory.replenishment_plan` | Yes. `inventory.reorder_points` is the separate reorder-point skill. |
| `marketing.promotion_report` | `marketing.promotion_performance` | No. Core's skill reports unused active codes only; the results report stays on-device over `promotions.performance`. |
| `marketing.website_change_review` | `marketing.website_draft_review` | Yes (renamed). |
| `marketing.campaign_brief` | `marketing.campaign_review` | No. `campaign_review` is the preview and scheduling approval for a draft campaign. The nearest Core skill is `marketing.seasonal_campaign_preview` (partial). |

The four manager ids Apple did not list: `manager.daily_briefing`, `manager.approval_backlog` and `manager.setup_readiness` are covered; `manager.weekly_review` has no Core skill (on-device only).

## 6. Core skills with no original catalogue id (additions)

46 of the 76 registered skills declare no catalogue id. 18 of them deliver an original outcome by assessment and are cited in the table; 28 are genuine additions. The additions come from the specialist intelligence rounds (Khalid round 1, Sara round 2, Zain round 3 finance controller, Ali operations, Maryam support, Noor marketing), which were specified against the owner's requirements and ERP reports, not against the 70.

**Khalid (manager)**: 12 registered, 3 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `manager.financial_health_watch`.
- Genuine additions: `manager.continuity_watch` (Subscription and business continuity), `manager.ledger_financial_insights` (Financial position).

**Sara (sales)**: 15 registered, 5 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `sales.discount_impact`, `sales.customer_opportunities`.
- Genuine additions: `sales.receivables_followup` (Payments owed by customers), `sales.sales_trend` (Sales trend), `sales.quotation_followup` (Quotation follow-up).

**Zain (finance)**: 17 registered, 16 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `finance.month_end_close`, `finance.monthly_briefing`.
- Genuine additions: `finance.vat_return_readiness` (VAT return preview), `finance.supplier_bills_due` (Supplier bills due), `finance.payables_ageing` (Supplier payables ageing), `finance.bank_reconciliation_gap` (Bank reconciliation gap), `finance.expense_anomalies` (Unusual expenses), `finance.cash_runway` (Cash runway), `finance.cost_centre_pl` (Profit by cost centre), `finance.fixed_assets_watch` (Fixed assets and depreciation), `finance.quotation_to_invoice` (Won quotations not yet invoiced), `finance.customer_credit_risk` (Customer credit risk), `finance.cash_forecast` (Cash forecast: 30, 60 and 90 days), `finance.financial_ratios` (Financial health indicators), `finance.recurring_expenses` (Recurring expenses), `finance.data_integrity` (Books integrity check).

**Ali (inventory)**: 13 registered, 4 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `inventory.supplier_cost_trend`, `inventory.fulfilment_backlog`.
- Genuine additions: `inventory.overstock_watch` (Overstock), `inventory.supplier_lateness` (Late supplier orders).

**Noor (marketing)**: 9 registered, 8 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `marketing.seasonal_campaign_preview`, `marketing.website_draft_review`, `marketing.promotion_performance`.
- Genuine additions: `marketing.campaign_review` (Campaign ready for review), `marketing.storefront_health` (Storefront health), `marketing.seasonal_offer_draft` (Seasonal offer draft), `marketing.sales_opportunities` (Products worth promoting), `marketing.seasonal_outlook` (Seasonal outlook).

**Maryam (support)**: 10 registered, 10 with no catalogue id declared.
- Deliver an original outcome by assessment (cited in section 3): `support.unanswered_conversations`, `support.unresolved_ageing`, `support.repeat_contact`, `support.complaint_patterns`, `support.escalation_candidates`, `support.return_refund_backlog`, `support.resolution_ready`, `support.service_quality`.
- Genuine additions: `support.escalation_followup` (Overdue escalations), `support.weekly_briefing` (Weekly support briefing).


Hygiene: because additions declare only their own ids, `workforce.skills.list` does not show that, for example, `marketing.website_draft_review` delivers `marketing.website_change_review@1`. Recorded as WFR-24 (a code change, not made here).

## 7. Genuine unsupported capabilities

Each is an original outcome that cannot be built today. The missing dependency, the owning team and what unblocks it are below; dates are not promised. Details and the exact ERP asks are in [roadmap-workforce.md](roadmap-workforce.md).

| # | Missing dependency | Original ids blocked | Kind | Owner team | What unblocks it | Roadmap |
|---|---|---|---|---|---|---|
| 1 | Approved customer messaging channel (transactional email, SMS or WhatsApp). Consent records exist; the email sender is inactive (`RESEND_API_KEY`, `SEDRA_EMAIL_FROM` not set) and production SMS is off. Sara's contract: "no customer channel is used and none is approved yet". | `marketing.abandoned_checkout`, `marketing.welcome_series`, `support.post_delivery_feedback`; sending part of `marketing.winback`, `sales.pickup_ready`, `inventory.back_in_stock_waitlist` | channel and owner approval | Core, with owner approval (cost control) | Owner approves a provider and its cost; Core activates one channel behind the existing approval flow, with transactional and marketing separated and opt-out honoured. | WFR-01 |
| 2 | Courier integration: accounts, tracking numbers on fulfilments, signed webhooks | `sales.courier_tracking` | integration | Core, owner decision on couriers | Owner chooses couriers and contracts; Core adds tracking data and webhooks; Apple shows tracking where a screen exists. | WFR-02 |
| 3 | Live payments (owner gate), gateway failure events, settlement or payout reports | `finance.payment_failure_alert`, `finance.settlement_monitor` | owner gate and data | Core (Payments), owner | Owner approves live BENEFIT and `SEDRA_LIVE_PAYMENTS_ENABLED`; Core emits failure events and ingests settlement data. | WFR-03 |
| 4 | Feedback or review store (capability matrix: reviews "Planned") | `support.negative_feedback_alert`, `support.post_delivery_feedback` (with #1) | data | Core and storefront; Apple for screens | Owner decides whether Sedra hosts public reviews; Core adds records and rating events. | WFR-04 |
| 5 | Purchase orders in ERP and Core: create, read, update, cancel, receive, item-to-supplier mapping and last price. ERP request A on issue 39, comment 7614722504 (also Ali contract section 5). | rest of `inventory.purchase_order_draft` (a purchase list task exists); item-level supplier lateness | ERP report and capability | ERP team, then Core | ERP answers per item (yes, no, later, shape, date); Core adds an approval-gated capability only after ERP confirms; Apple shows the prepared order. | WFR-05 |
| 6 | ERP finance reports requested on issue 39: `vat_return`, `closed_periods`, credit and debit note flags, supplier prepayments, depreciation fields, `data_integrity`, balance-sheet classification, `monthly_expenses` (comments 7603281029 and 7614722504 section B) | upgrades only: `finance.month_end_pack` period close read-back; no original id is fully blocked | ERP report | ERP team, then Core | ERP confirms contracts; Core adds names to its report enum; until then skills say "not available", never zero. | WFR-06 |
| 7 | Back-in-stock waitlist records (storefront notify-me) | `inventory.back_in_stock_waitlist` | data | Core and storefront | Product decision plus records; sending also needs #1. | WFR-07 |
| 8 | Structured stock-adjustment history (which variant, who, how much) and a capability to release a reservation (Ali contract section 5) | `inventory.count_discrepancy`; the prepared step of `inventory.stale_reservations` | capability | Core | Core records adjustments per item and adds a release capability. | WFR-08 |
| 9 | Promotion start and end dates on `promotions.list` (Noor contract, "Core gaps") | the "ending" part of `marketing.promotion_watch` | data | Core | Additive date fields on promotions. | WFR-09 |
| 10 | Cost of goods without an active ledger: Core stores no cost per variant; margin comes from ERP `product_profitability` and real-merchant accounting activation is off | `finance.product_profitability` (partial today) | owner gate and data | Owner, Core, ERP | Owner activates accounting for real merchants, or decides Core stores a variant cost. | WFR-10 |
| 11 | Helpdesk response fields (`due_at`, `breached` reserved) and ERP dispute and refund status per invoice (Maryam contract section 6; ERP says it waits for a later round) | accuracy of `support.response_sla` (covered); no id blocked | data | Core (helpdesk), ERP | Add the fields; request the ERP view, which is not yet in Core's formal request. | WFR-11 |

Limitations by specialist in the contract docs: Ali (purchase orders, supplier mapping, goods receipts, adjustment history, reservation release: section 5 of `workforce-operations-ali.md`), Maryam (ERP dispute and refund status, SLA fields: section 6 of `workforce-support-maryam.md`), Noor (promotion dates, nested website editor: "Core and ERP requests" of `workforce-marketing-noor.md`).

Status of the ERP request at the time of writing: ERP's earlier reply (7600508408) says purchase orders exist (`purchase_order.issued`, `purchase.invoiced` accepts `purchase_order_event_id`) but the full contract of request A is unanswered. The last comment on the issue (7614740553, Guardian, 2026-12-11 08:33 UTC) says no ERP session was reachable and gives no ETA. The ERP team must pick it up from the issue.

## 8. Roadmap entries added

[roadmap-workforce.md](roadmap-workforce.md) is created by this change (no workforce roadmap or backlog existed in Core's docs; the owner's tracker is in another repository). It holds:

- WFR-01 to WFR-11: the unsupported capabilities above.
- WFR-20 to WFR-22: buildable skills with no dependency (not built, plus partial ones whose gap is Core logic), by specialist.
- WFR-23: Khalid's weekly review as a proactive Core skill.
- WFR-24: housekeeping (declare original ids in `covers`, update the owner's tracker, correct the "not stored" note in the Maryam contract).

Nothing is scheduled, activated or dispatched by this document. Prioritisation belongs to the owner.
