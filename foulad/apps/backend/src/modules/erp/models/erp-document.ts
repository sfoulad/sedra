import { model } from "@medusajs/framework/utils"

/**
 * Archive of the PDFs the ERP issued for a business (invoices, credit notes), kept by Core because the ERP issues each
 * document ONCE per language and never again (sedra-erp endpoint/sedra_erp/documents.py: later calls answer 409
 * already_issued with the recorded hash only). One row per business, ERP event id and language; unique, so a document
 * is archived exactly once. This is a document archive, not accounting: no amounts, no numbering, no ledger data.
 *
 * The bytes live in the private business-document store (foulad_payment_attachment, tenant-scoped, never public);
 * `storage_key` is that row's id. `sha256` is the ERP's recorded hash of the bytes (verified when they arrived).
 */
export const ErpDocument = model
  .define("foulad_erp_document", {
    id: model.id({ prefix: "erpd" }).primaryKey(),
    tenant_id: model.text(),
    /** The Core outbox event the ERP document was created for (`ord_<order>:invoiced`, `ret_<return>:returned`). */
    event_id: model.text(),
    kind: model.enum(["invoice", "credit_note"]),
    language: model.enum(["en", "ar"]),
    /** The ERP document name, as the ERP returned it. */
    document: model.text(),
    storage_key: model.text(),
    sha256: model.text(),
    size: model.number(),
    content_type: model.text().default("application/pdf"),
    /** When the ERP issued it (its answer's issued_at when known), and when Core stored it. */
    issued_at: model.dateTime().nullable(),
    stored_by: model.text().nullable(),
  })
  .indexes([{ name: "IDX_foulad_erp_document_unique", on: ["tenant_id", "event_id", "kind", "language"], unique: true, where: "deleted_at IS NULL" }])
