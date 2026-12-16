import { model } from "@medusajs/framework/utils"

/**
 * The central merchant business profile (one per business): the single source of truth for the business's public
 * identity, reused by the storefront, legal pages, receipts, the Sedra app and AI assistants. Every column is optional,
 * so an incomplete profile never blocks checkout or publishing.
 *
 * Values here are entered by the business (status "unverified"). Verified legal identity is never written by a person
 * or an assistant: `verified_identity` is a snapshot recorded only by the business verification flow when it reaches
 * "verified" (src/lib/foulad/business-profile.ts recordVerifiedIdentity). `provenance` holds, per field, who set it,
 * how (directly or as an approved assistant proposal) and when.
 */
export const BusinessProfile = model
  .define("foulad_business_profile", {
    id: model.id({ prefix: "bprof" }).primaryKey(),
    tenant_id: model.text().index(),
    trading_name_en: model.text().nullable(),
    trading_name_ar: model.text().nullable(),
    legal_name_en: model.text().nullable(),
    legal_name_ar: model.text().nullable(),
    legal_entity_type: model.text().nullable(),
    cr_number: model.text().nullable(),
    cr_branch: model.text().nullable(),
    registered_address_en: model.text().nullable(),
    registered_address_ar: model.text().nullable(),
    contact_phone: model.text().nullable(),
    contact_whatsapp: model.text().nullable(),
    contact_email: model.text().nullable(),
    contact_address_en: model.text().nullable(),
    contact_address_ar: model.text().nullable(),
    opening_hours_en: model.text().nullable(),
    opening_hours_ar: model.text().nullable(),
    logo_asset_id: model.text().nullable(),
    logo_url: model.text().nullable(),
    favicon_asset_id: model.text().nullable(),
    favicon_url: model.text().nullable(),
    social: model.json().nullable(),
    provenance: model.json().nullable(),
    verified_identity: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id"], unique: true, where: "deleted_at IS NULL" }])
