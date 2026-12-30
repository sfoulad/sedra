import { z } from "zod"
import { roleIn } from "../authz"
import { defineCapability } from "../registry"
import { rebuildUnbuilt } from "../erp/emit"
import { erpSyncStatus, previewRetryFailed, retryFailedErpEvents } from "../erp/outbox"
import { releaseHeldEvents, RELEASE_LIMIT_MAX } from "../erp/release-held"
import { recoverEvents, recoveryReport, REQUEUE_MAX_PER_CALL, RECOVERY_REASON_MIN } from "../erp/recovery"
import { RELEASE_REASONS } from "../erp/release-allowlist"
import { assertSupersedeAvailable, supersedeBlockedEvent } from "../erp/supersede"
import { HELD_REFUND_LIST_CAPABILITY, HELD_REFUND_RECONCILE_CAPABILITY, listHeldRefunds, reconcileHeldRefund } from "../erp/held-refunds"
import { requestProvisioningAgain } from "../erp/provision"
import { erpBusinessOf } from "../erp/business"
import { erpSetupStatus } from "../erp/setup"
import { buildOverallStatus, overallStatusFrom, unknownOverallStatus } from "../erp/overall-status"
import { assertFeature } from "../business-modules"
import { reconciliationMovements } from "../erp/reconciliation-movements"
import { outstandingOf } from "../erp/installments"
import { resolveRoundingDiscrepancy, ROUNDING_CAPABILITY } from "../erp/rounding-resolution"
import { REPORT_CATALOGUE, REPORT_FILTER_SHAPE, reportGate } from "../erp/report-catalog"
import { FINANCE_REPORTS, FINANCE_REPORT_PERIODS, VAT_FAMILY, runFinanceReport } from "../erp/finance-reports"

/**
 * Accounting sync with the ERP ledger (ADR 0021), behind the erp_sync release switch (on by default; SEDRA_DISABLE_ERP_SYNC turns it off, and the capabilities are then unlisted and refused).
 * Merchant scope: the business's own managers and owners (and platform admins, who hold owner in any business).
 * MCP parity: both are MCP tools when the flag is on; retry_failed is sensitive, so every caller (person or AI)
 * gets an approval request that a manager or owner decides in the Sedra app.
 */
// Deterministic ERP event ids (lib/foulad/erp/events.ts): <prefix>_<source id>:<fact or version>, e.g. ord_order_01..:invoiced, ref_..:refunded, prd_..:v2.
const eventId = z.string().min(8).max(96).regex(/^(ord|pay|ret|ref|psp|cb|prd|cus|prof|pur|ppay|bnk)_[A-Za-z0-9_.-]+:(invoiced|captured|cancelled|returned|refunded|deposit|settled|opened|paid|cleared|v[0-9]{1,9})$/)

defineCapability({
  name: "accounting.sync_status",
  title: "Accounting sync status",
  description: "Shows whether the business's sales are reaching its accounting ledger: the ledger provisioning state (none, requested, provisioning, ready, suspended, failed) and step, the financial event outbox counts (pending, sent, applied, dead letter, blocked by a dead letter), the reconciliation counts against the ledger (matched, mismatch, missing) and the last error reason code, plus overall (code, title, message and next_step in English and Arabic: one plain statement, identical to the one in accounting.setup_status; display only). Read-only; contains no customer data.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => {
    // Additive `overall` (display only; no switch is read or changed): the same plain statement accounting.setup_status carries.
    // The sync facts are this capability's own answer, so their failure still fails it. The setup read only feeds `overall`: if it fails, the statement reads unknown.
    const [sync, setup] = await Promise.all([erpSyncStatus(ctx.container, ctx.tenantId!), erpSetupStatus(ctx.container, ctx.tenantId!).catch(() => null)])
    const overall = setup ? buildOverallStatus({ setup, sync }) : unknownOverallStatus()
    return { ...sync, overall }
  },
})

defineCapability({
  name: "accounting.setup_status",
  title: "Accounting setup status",
  description: "Where the business's accounting setup stands, in the merchant's words. Accounting is set up automatically in the background for eligible businesses (a Bahrain business trading in BHD whose plan includes accounting); this never needs a request. state: not_eligible (reason not_in_plan, not_bahrain, paused or not_available), waiting_for_details (missing lists each detail the ledger needs, such as the commercial registration number or a branch address with block, road and building, with where to complete it; a queued ledger picks it up within minutes of saving, otherwise it applies at the first sale or payment), setting_up (nothing is needed; reason paused while new setups are paused by the platform; before the business's first sale or payment no ledger exists yet, the message says so and accounting.sync_status reads provisioning state none), ready (books_start_at is the date the books begin: earlier sales are not imported, and counted as skipped_pre_ledger; reconciliation_required counts refunds or chargebacks of earlier sales paid out after the books began, kept for reconciliation), failed (retry with accounting.retry_failed, which a manager approves) or suspended. Titles and messages are in English and Arabic; overall is one plain statement of the whole situation (also in accounting.sync_status), including when accounting is not switched on yet. Contains no ledger identifiers, hosts or secrets. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => {
    // The sync read only feeds `overall`: if it fails the statement reads unknown and the setup status is returned as usual.
    const syncP = erpSyncStatus(ctx.container, ctx.tenantId!)
    syncP.catch(() => undefined)
    const status = await erpSetupStatus(ctx.container, ctx.tenantId!)
    // Additive: readiness (docs/contracts/accounting-setup-readiness.md). A failure to compute it never hides the setup state and never reads as complete (error: readiness_unavailable).
    // Loaded on use: keeps the capability module light for its other callers.
    const readiness = await require("../accounting-setup-readiness").accountingReadiness(ctx.container, ctx.tenantId!, status).catch(() => ({ complete: false, error: "readiness_unavailable", blocking_reasons: [] }))
    return { ...status, readiness, overall: await overallStatusFrom(status, syncP) }
  },
})

defineCapability({
  name: "accounting.retry_failed",
  title: "Retry failed accounting events",
  description: "Puts the business's dead-lettered accounting events (all, or the listed event ids) back in the outbox for delivery, and asks for the ledger to be provisioned again when its setup failed. Always needs a manager's or owner's approval in the Sedra app; the ledger never posts an event twice. Left as they are and listed in excluded: events a person acknowledged or that are already in the ledger, booking events (held until booking accounting is approved), events that fail the contract, are dated in a filed VAT period or would exceed the refund cap. Each requeue is recorded on the event and in the audit log.",
  action: "sensitive",
  // No accounting write scope exists; re-delivering order and payment events is an orders write.
  scope: "orders:write",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({ event_ids: z.array(eventId).max(100).optional() }).strict(),
  preview: async (ctx, input) => ({
    ...(await previewRetryFailed(ctx.container, ctx.tenantId!, input.event_ids)),
    would_request_provisioning: !input.event_ids?.length && (await erpBusinessOf(ctx.container, ctx.tenantId!))?.state === "failed",
  }),
  handler: async (ctx, input) => {
    const r = await retryFailedErpEvents(ctx.container, ctx.tenantId!, input.event_ids, { rebuild: rebuildUnbuilt, by: { id: ctx.actor.id, role: roleIn(ctx.actor, ctx.tenantId!) ?? null, requestId: ctx.requestId ?? null } })
    // A failed ledger setup is requested again only by a call without a list of events (the whole business).
    const provisioning = input.event_ids?.length ? false : await requestProvisioningAgain(ctx.container, ctx.tenantId!)
    return { ...r, provisioning_requested: provisioning }
  },
})

// Hold reasons the code can release at all (release-allowlist.ts RELEASE_CATALOGUE); which types each may release is the env allowlist's decision.
const releaseHeldInput = z.object({
  reasons: z.array(z.enum(RELEASE_REASONS)).min(1).max(RELEASE_REASONS.length),
  types: z.array(z.string().regex(/^[a-z_]+\.[a-z_]+$/)).max(20).optional(),
  limit: z.number().int().min(1).max(RELEASE_LIMIT_MAX).default(100),
  /** The ordered event_ids and digest a dry run returned: binds the approval to exactly those events. Both or neither; a request without them is never executed. */
  event_ids: z.array(z.string().trim().min(1).max(128)).min(1).max(RELEASE_LIMIT_MAX).optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict()
const releaseArgs = (ctx: any, input: z.infer<typeof releaseHeldInput>) => ({ tenantId: ctx.tenantId!, reasons: input.reasons, types: input.types, limit: input.limit, eventIds: input.event_ids, digest: input.digest })

defineCapability({
  name: "accounting.release_held",
  title: "Release held ERP events",
  description: "Platform administrators only, and OFF unless the platform sets SEDRA_ERP_RELEASE_HELD_ALLOWLIST (reason to event types; unset releases nothing and every call, preview included, is refused). After the ERP has confirmed a wire contract, moves the business's held outbox events back to pending so they are delivered (the ledger never posts an event twice; stored events are never rewritten). Two steps: a dry run (or a request without event_ids) lists the exact event_ids in release order and a digest; the approved request must carry those event_ids and digest, and is refused if the set that would be released is no longer exactly that list. Only held rows whose reason AND type are on the allowlist, whose emitter flag is on (standalone refunds need SEDRA_ERP_STANDALONE_REFUND, inventory needs SEDRA_ERP_INVENTORY_EMITTER), that are not marked unreleasable, whose stored event passes the contract check and whose dependencies are not held are released. Every such row is then revalidated against live state in the same step (the order and invoice are live, a credit is still within the invoice's outstanding credit given credits recorded since, its date is not in a filed VAT period, a partial cancellation still equals the remaining correction); a row that fails stays held exactly as stored and is listed as blocked (credit_exceeds_outstanding, amount_changed, closed_period, invoice_missing, order_not_found), and the revalidation outcome is part of the digest. Always needs a person's approval in the Sedra app. Never runs on a schedule.",
  action: "sensitive",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  platformOnly: true,
  feature: "erp_sync",
  input: releaseHeldInput,
  preview: async (ctx, input) => releaseHeldEvents(ctx.container, { ...releaseArgs(ctx, input), dryRun: true }),
  handler: async (ctx, input) => releaseHeldEvents(ctx.container, { ...releaseArgs(ctx, input), by: ctx.actor.id }),
})

defineCapability({
  name: "accounting.recovery_report",
  returnsUntrustedContent: true,
  title: "Classification report of failed or waiting accounting events",
  description: "Read-only breakdown of this business's accounting outbox events that are failed or waiting: counts per status, cause (with who owns the fix and whether it is by design or a defect), event type and age, and exact amounts per currency (never added across currencies; BHD has 3 decimals), plus the ledger and VAT effect of each type. Contains reason codes, ids and amounts only: no customer data, no ledger identifiers, no secrets. Also returned as machine-readable JSON for evidence. Nothing is written and the ledger is not contacted.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => recoveryReport(ctx.container, { tenantId: ctx.tenantId! }),
})

const recoveryInput = z.object({
  event_ids: z.array(eventId).min(1).max(REQUEUE_MAX_PER_CALL),
  reason: z.string().trim().min(RECOVERY_REASON_MIN).max(500),
  tenant_kind: z.enum(["real", "test"]),
  dry_run: z.boolean().default(true),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict()
const recoveryArgs = (mode: "requeue" | "acknowledge_unrecoverable") => (ctx: any, i: z.infer<typeof recoveryInput>, dryRun: boolean) => ({
  tenantId: ctx.tenantId!, mode, eventIds: i.event_ids, reason: i.reason, tenantKind: i.tenant_kind, dryRun, digest: i.digest,
  actor: { id: ctx.actor.id, role: roleIn(ctx.actor, ctx.tenantId!) ?? "unknown" }, requestId: ctx.requestId,
})

defineCapability({
  name: "accounting.requeue_event",
  title: "Requeue one failed accounting event",
  description: "People only (a manager or owner holding the invoice permission; never AI, integrations or a Sedra administrator acting as the business). Puts up to 25 named dead-lettered events of one business back in the outbox, one by one, after a dry run (the default) that shows each event, its amount, cause and the ERP posting status. Before any requeue the ledger is asked read-only by event id whether it already holds the document: if it does the event is marked posted_at_erp and NOT re-sent; if the status cannot be established the event is refused (posting_status_unknown). Refused: causes that are not retryable (ERP rejection, not deployed or flag off, not eligible), closed VAT periods, a refund above its invoice, a QA business unless tenant_kind is typed test, and more than 50 recovery actions per business per day. The event id and stored event are never changed; attempts, last error and timestamps are kept and a history entry and an audit row are appended. Executing needs the digest of the dry run and a reason; repeating the same call is a no-op.",
  action: "write", scope: "orders:write", minRole: "manager", permission: "invoices.issue", tenantScoped: true, humanOnly: true, feature: "erp_sync",
  mcpExempt: "Recovery of a financial event is a person's decision after reading the dry run; it is never offered to AI assistants or integrations.",
  input: recoveryInput,
  handler: async (ctx, i) => recoverEvents(ctx.container, recoveryArgs("requeue")(ctx, i, i.dry_run)),
})

defineCapability({
  name: "accounting.acknowledge_unrecoverable",
  title: "Acknowledge a failed accounting event as unrecoverable",
  description: "People only (manager or owner holding the invoice permission). Records, per event and with a mandatory reason, that a dead-lettered event with a non-retryable cause cannot be recovered. The row is not changed and not deleted: the acknowledgement is appended to its recovery history and audited, and the report shows it separately. Dry run first (the default), at most 25 events per call, same daily cap and test-business typing as accounting.requeue_event. Repeating the same call is a no-op.",
  action: "write", scope: "orders:write", minRole: "manager", permission: "invoices.issue", tenantScoped: true, humanOnly: true, feature: "erp_sync",
  mcpExempt: "Giving up on a financial event is a person's decision; it is never offered to AI assistants or integrations.",
  input: recoveryInput,
  handler: async (ctx, i) => recoverEvents(ctx.container, recoveryArgs("acknowledge_unrecoverable")(ctx, i, i.dry_run)),
})

defineCapability({
  name: "accounting.supersede_blocked",
  title: "Correct an event blocked by a closed period",
  description: "Accounting correction by a person, never by AI or integrations: an accounting event that ERP refused because its date is inside a closed accounting period (event_id of the blocked event) is superseded by a NEW event with a NEW event id, the same content and the corrected date (YYYY-MM-DD, outside every filed period) and a reason. The original stays blocked and visible in reconciliation with a reference to its correction; Sedra never changes the date of the original or reuses its event id, and never changes a date by itself. Use dry_run to see the new event id first. Only a refund (payment.refunded) or payment receipt (payment.captured) can be corrected. Refused (superseding_date_in_closed_period) when the new date is the blocked date or inside any period that is closed or filed in Sedra or reported closed by the ledger, and refused (superseding_amount_exceeds_remaining) when the amount would exceed what is still eligible on the order after every other credit; the date is never adjusted and both checks are repeated when the correction is made. Also refused when the event was already superseded or was not refused for a closed period.",
  action: "write",
  scope: "orders:write",
  minRole: "manager",
  permission: "vat.manage",
  tenantScoped: true,
  humanOnly: true,
  mcpExempt: "An accounting correction in a closed period is decided and made by a person in the Sedra app; AI assistants may read the blocked items in the bank_reconciliation report but never correct them.",
  feature: "erp_sync",
  input: z.object({
    event_id: z.string().trim().min(8).max(96).regex(/^[A-Za-z0-9_.:-]+$/),
    new_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
    reason: z.string().trim().min(3).max(300),
    dry_run: z.boolean().optional(),
  }).strict(),
  preview: async (ctx, i) => (assertSupersedeAvailable(), supersedeBlockedEvent(ctx.container, { tenantId: ctx.tenantId!, originalEventId: i.event_id, newDate: i.new_date, reason: i.reason, by: ctx.actor.id ?? "", dryRun: true })),
  handler: async (ctx, i) => (assertSupersedeAvailable(), supersedeBlockedEvent(ctx.container, { tenantId: ctx.tenantId!, originalEventId: i.event_id, newDate: i.new_date, reason: i.reason, by: ctx.actor.id ?? "", dryRun: !!i.dry_run, correlationId: (ctx as any).requestId ?? null })),
})

defineCapability({
  name: HELD_REFUND_LIST_CAPABILITY,
  title: "Held refunds awaiting accounting",
  description: "Lists refunds already given back to customers that Sedra holds and never sends to the accounting ledger (never releasable), oldest first: event_id, order_id, payment_record_id, refund_id, amount (exact decimal string), currency, provider, hold reason, age_days and the reconciliation a person recorded, if any. reconcilable is true where accounting.reconcile_held_refund applies. state: outstanding (default), reconciled or all; page with limit (at most 100) and offset. Also returns the outstanding and reconciled counts. Core's own records: no ledger is contacted and nothing is written. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  feature: "erp_sync",
  input: z.object({ state: z.enum(["outstanding", "reconciled", "all"]).optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).max(100000).optional() }).strict(),
  handler: async (ctx, i) => listHeldRefunds(ctx.container, ctx.tenantId!, i),
})

const heldRefundArgs = (ctx: any, i: { event_id: string; accounting_document_reference: string; reconciliation_reason: string }, dryRun: boolean) => ({
  tenantId: ctx.tenantId!, eventId: i.event_id, accountingDocumentReference: i.accounting_document_reference, reason: i.reconciliation_reason,
  actor: ctx.actor, approvalId: ctx.approvedExecution?.approvalId ?? null, dryRun,
})
defineCapability({
  name: HELD_REFUND_RECONCILE_CAPABILITY,
  title: "Record a held refund as reconciled in accounting",
  description: "Records that a person has already booked a held refund (accounting.held_refunds, reconcilable true) in accounting: needs the accounting document reference and a reconciliation_reason. Bookkeeping only: nothing is sent to the ledger, nothing is released or posted, the held row stays as it is and is never deleted. Repeating the same call returns the same record; a different reference or reason is refused (already_reconciled). Refused with held_refund_reconcile_disabled until the platform enables it (SEDRA_HELD_REFUND_RECONCILE_ENABLED). A manager or owner holding the invoice permission; an AI assistant's call only creates a proposal a person approves.",
  action: "write",
  scope: "orders:write",
  minRole: "manager",
  permission: "invoices.issue",
  tenantScoped: true,
  returnsUntrustedContent: true,
  humanApproval: true,
  feature: "erp_sync",
  input: z.object({
    event_id: z.string().trim().min(8).max(96).regex(/^[A-Za-z0-9_.:-]+$/),
    accounting_document_reference: z.string().trim().min(3).max(100),
    reconciliation_reason: z.string().trim().min(3).max(300),
  }).strict(),
  preview: async (ctx, i) => reconcileHeldRefund(ctx.container, heldRefundArgs(ctx, i, true)),
  handler: async (ctx, i) => reconcileHeldRefund(ctx.container, heldRefundArgs(ctx, i, false)),
})

const reportDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
defineCapability({
  name: "finance.erp_report",
  title: "Accounting report from the ledger",
  description: "Reads one accounting report from the business's ERP ledger (the accounting system of record; Sedra computes nothing itself). Choose `report` (its description lists every report and the filters each takes; a filter a report does not take is refused) and a period (today, this_month, last_month, this_quarter, last_quarter, this_year, last_year) or from and to as YYYY-MM-DD. Needs: general_ledger an account, customer_statement and supplier_statement a party_id, bank_reconciliation optionally statement_balance (gives the difference), vat_return and the profit, cash-flow, budget, cost-centre and profitability reports from and to, closed_periods only `to`. vat_return is shaped from the ledger by tax class and, once recorded with finance.vat.close_period, carries the filing lifecycle; Sedra does not submit to the tax authority. Amounts are decimal strings in the ledger currency (never add different currencies); counts, limits and quantities are plain numbers. A business without an active ledger gets available=false with reason erp_not_active; a report the ledger does not have yet gets available=false with reason report_not_available_yet (not an error, try later). Discount given counts only lines whose list price Core sent: no recorded list price means not recorded, never that none was applied. bank_match_suggestions only suggests and clears nothing (clearing is finance.bank.clear); expense_duplicates only lists candidates. Assistants receive ids, amounts, dates and statuses with party names, contact details and registration numbers withheld, and cannot search by name. Beta. Read-only. Contract: docs/contracts/erp-finance-reports.md.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    report: z.enum(FINANCE_REPORTS).describe(REPORT_CATALOGUE),
    period: z.enum(FINANCE_REPORT_PERIODS).optional(),
    from: reportDate.optional(),
    to: reportDate.optional(),
    account: z.string().trim().min(1).max(140).optional(),
    party_id: z.string().trim().min(1).max(140).optional(),
    statement_balance: z.string().trim().regex(/^-?\d{1,12}(\.\d{1,3})?$/, "Use a decimal such as 1250.500").optional(),
    ...REPORT_FILTER_SHAPE,
  }).strict(),
  handler: async (ctx, input) => {
    // Plan gate (2026-12-05): a plan that explicitly sets vat_reports or banking to false refuses that report. Unset means
    // included, so a business on a normal plan reaches runFinanceReport and gets the ledger reason when it has no ledger.
    const feature = VAT_FAMILY.has(input.report) ? "vat_reports" : input.report === "bank_reconciliation" ? "banking" : reportGate(input.report)?.feature ?? null
    if (feature) await assertFeature(ctx.container, ctx.tenantId!, feature, "This report is not included in this business's plan")
    return runFinanceReport(ctx.container, ctx.tenantId!, input)
  },
})

defineCapability({
  name: "finance.installments.outstanding",
  title: "Outstanding instalments",
  description: "Lists the customer instalments still owed (overdue, upcoming or partly paid), from the instalment schedules the business's ledger holds (the payment_plans report): invoice, order, customer, due date, amount, paid and remaining, with counts and the overdue total. Choose the as-of date with to (YYYY-MM-DD, default today) and filter with status. A business without an active ledger gets available=false with reason erp_not_active. Beta. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ to: reportDate.optional(), status: z.enum(["overdue", "upcoming", "partial"]).optional() }).strict(),
  handler: async (ctx, input) => {
    const r: any = await runFinanceReport(ctx.container, ctx.tenantId!, { report: "payment_plans", ...(input.to ? { from: input.to, to: input.to } : { period: "today" }) } as any)
    if (!r.available) return r
    return { available: true, status: "beta", source: "erp", period: r.period, ...outstandingOf(r.data, input.status) }
  },
})

defineCapability({
  name: "finance.bank.reconciliation_movements",
  returnsUntrustedContent: true,
  title: "Bank reconciliation movements",
  description: "Lists each money movement kept for bank reconciliation (reconciliation_required: a refund or chargeback paid out after the books began for an order placed before them, which the ledger cannot post yet), newest first: amount (exact decimal string, BHD 3 decimals), currency, date, direction (in or out), source_id, event_id, reconciliation_status (outstanding: not yet in the ledger) with English and Arabic labels. Also returns totals per currency (in, out, net over every movement, never added across currencies) and the outstanding count. Page with limit (default 50, at most 100) and before (the last item's event_id; next_before is set while has_more is true). Core's own records: no ledger is contacted and nothing is written. Contains no ledger identifiers, hosts or secrets. Needs the banking feature of the plan. Beta. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({ limit: z.number().int().min(1).max(100).optional(), before: z.string().trim().min(8).max(96).optional() }).strict(),
  handler: async (ctx, input) => {
    await assertFeature(ctx.container, ctx.tenantId!, "banking", "This report is not included in this business's plan")
    return { status: "beta", source: "core", ...(await reconciliationMovements(ctx.container, ctx.tenantId!, input)) }
  },
})

const roundingArgs = (ctx: any, i: { event_id: string; reason: string; dry_run?: boolean }, dryRun: boolean) => ({
  tenantId: ctx.tenantId!, eventId: i.event_id, reason: i.reason, by: ctx.actor.id ?? "", role: (ctx.actor.memberships?.[ctx.tenantId!] as string | undefined) ?? (ctx.actor.platformAdmin ? "platform_admin" : undefined),
  dryRun, correlationId: ctx.requestId ?? null,
})
defineCapability({
  name: ROUNDING_CAPABILITY,
  title: "Resolve a one-fil accounting discrepancy",
  description: "Acknowledges and closes a difference of exactly 0.001 (one fil) between Sedra's figure and the ledger's figure for one accounting document (event_id of an applied invoice, payment receipt or refund), with a reason. A person only, never AI or integrations. Nothing is changed or sent: the invoice, the original event and its id and every stored amount stay exactly as they were, no event goes to the ledger and no entry is posted; the resolution is a separate record on the document (who, role, reason, before and after figures, time) plus an audit entry, and the document then reads resolved_rounding in accounting.sync_status (reconcile.resolved_rounding and reconcile_discrepancies) instead of an open discrepancy. One resolution per document; repeating it with the same reason returns the same result. Use dry_run to see the figures first. Refused: nothing_to_resolve (no difference), discrepancy_exceeds_one_fil (any other difference, including 0.002), already_resolved, document_dead_lettered, document_not_applied, no_ledger_figure, rounding_period_closed (the document's date is in a filed or closed period; the date is never changed) and rounding_period_check_unavailable.",
  action: "write",
  scope: "orders:write",
  minRole: "manager",
  permission: "vat.manage",
  tenantScoped: true,
  humanOnly: true,
  mcpExempt: "Closing an accounting discrepancy is decided and made by an authorised person in the Sedra app; AI assistants may read open and resolved items in accounting.sync_status but never resolve them.",
  feature: "erp_sync",
  input: z.object({
    event_id: z.string().trim().min(8).max(96).regex(/^[A-Za-z0-9_.:-]+$/),
    reason: z.string().trim().min(3).max(300),
    dry_run: z.boolean().optional(),
  }).strict(),
  preview: async (ctx, i) => resolveRoundingDiscrepancy(ctx.container, roundingArgs(ctx, i, true)),
  handler: async (ctx, i) => resolveRoundingDiscrepancy(ctx.container, roundingArgs(ctx, i, !!i.dry_run)),
})
