import { model } from "@medusajs/framework/utils"

/**
 * Merchant-specific data about one platform customer (the Medusa customer stays the single identity).
 * Membership itself is the tenant-customer link; this row holds what only that business may see: notes,
 * consent and communication preferences. Created when a business first records such data.
 */
export const CustomerRelationship = model
  .define("foulad_customer_relationship", {
    id: model.id({ prefix: "crel" }).primaryKey(),
    tenant_id: model.text().index(),
    customer_id: model.text().index(),
    status: model.enum(["active", "blocked", "erased"]).default("active"),
    notes: model.text().nullable(),
    marketing_consent: model.boolean().default(false),
    consent_updated_at: model.dateTime().nullable(),
    consent_source: model.text().nullable(),
    communication_preferences: model.json().nullable(),
    loyalty: model.json().nullable(),
    updated_by: model.text().nullable(),
    // Business classification, per merchant (the same person can be retail at one shop and a business client at another).
    customer_kind: model.enum(["retail", "business", "both"]).default("retail"),
    // Who set it: "default" (never classified), "merchant" (a person at this business), "migrated" (historical B2B signal).
    kind_source: model.text().default("default"),
    // Merchant-entered business profile, private to this business. Never taken from shopper-written customer data.
    company_name: model.text().nullable(),
    cr_number: model.text().nullable(),
    vat_number: model.text().nullable(),
    billing_address: model.json().nullable(),
    payment_terms: model.text().nullable(),
    kind_updated_at: model.dateTime().nullable(),
  })
  .indexes([{ on: ["tenant_id", "customer_id"], unique: true, where: "deleted_at IS NULL" }, { on: ["tenant_id", "customer_kind"], where: "deleted_at IS NULL" }])
