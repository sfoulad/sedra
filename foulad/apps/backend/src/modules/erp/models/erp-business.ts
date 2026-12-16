import { model } from "@medusajs/framework/utils"

/**
 * One row per business that has asked for an ERP ledger (ADR 0021). Written lazily, before the business's first
 * financial event. `erp_business_id` is derived once from the tenant id (lib/foulad/erp/business.ts) and never
 * changes: it is the X-Sedra-Business id the ERP gateway sees. Core records the request and its state only; the ERP
 * side creates the site. No row means the state "none".
 */
export const ErpBusiness = model
  .define("foulad_erp_business", {
    id: model.id({ prefix: "erpb" }).primaryKey(),
    tenant_id: model.text().unique(),
    erp_business_id: model.text().unique(),
    state: model.enum(["requested", "provisioning", "ready", "suspended", "failed"]).default("requested"),
    requested_at: model.dateTime(),
    state_changed_at: model.dateTime(),
    /**
     * When this business's books begin: the moment its ledger was requested (or, for a ledger requested by a fact, that
     * fact's own time). Facts of orders placed before it are never posted (no history is replayed): their money events are
     * recorded as skipped with reason pre_ledger. Null on ledgers requested before this field existed: no cut-off, they
     * keep receiving everything (existing rows are never rewritten).
     */
    books_start_at: model.dateTime().nullable(),
    /** When provisioning was first started at ERP (the hourly start budget counts these). */
    provision_started_at: model.dateTime().nullable(),
    /**
     * The accounting setup state (waiting_for_details | failed) the merchant was last notified about, and that inbox item's action
     * reference: one notification per state transition, resolved when the state moves on (lib/foulad/erp/notice.ts).
     */
    setup_notice_state: model.text().nullable(),
    setup_notice_ref: model.text().nullable(),
    /** The ERP site's company name, read from ERP's status endpoint once the site is active (informational: the endpoint resolves the company itself). */
    erp_company: model.text().nullable(),
    /** The ERP provisioning agent's step (requested, db_ready, registered, configured, active), as last reported. */
    erp_step: model.text().nullable(),
    /** Provisioning calls made since the last success, and when the next one may be made (backoff). */
    provision_attempts: model.number().default(0),
    provision_next_at: model.dateTime().nullable(),
    /** A reason code only (never a message from the ERP body). */
    last_error_reason: model.text().nullable(),
    /** ERP to Core feed: the last cursor stored after its page was durably applied (null: from the start). */
    feed_cursor: model.text().nullable(),
    feed_pulled_at: model.dateTime().nullable(),
    /** A reason code only, for the last failed pull (null after a successful one). */
    feed_error_reason: model.text().nullable(),
    /** Inbound reconciliation of the feed: matched | behind (ERP published more than Core holds yet) | mismatch. */
    feed_reconcile_status: model.text().nullable(),
    feed_reconciled_at: model.dateTime().nullable(),
  })
