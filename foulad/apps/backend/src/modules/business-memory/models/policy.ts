import { model } from "@medusajs/framework/utils"

/**
 * A business policy or restriction (for example "maximum discount 15%"). Machine-checkable rule types are checked by
 * the pipeline on the capabilities they cover: a "block" policy refuses an assistant's call, people get warnings; "guideline" policies are
 * advisory text. An assistant can only propose a policy; a person activates, rejects or revokes it.
 */
export const BusinessPolicy = model
  .define("foulad_business_policy", {
    id: model.id({ prefix: "pol" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    title: model.text(),
    statement: model.text(),
    rule_type: model.enum(["max_discount_percent", "max_discount_amount", "min_price", "max_price_decrease_percent", "guideline"]),
    /** { value, currency_code? } for checkable rules. */
    params: model.json().nullable(),
    enforcement: model.enum(["block", "warn"]).default("block"),
    status: model.enum(["proposed", "active", "rejected", "revoked", "superseded"]).default("proposed"),
    supersedes_id: model.text().nullable(),
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    decided_by: model.text().nullable(),
    decided_at: model.dateTime().nullable(),
    decision_note: model.text().nullable(),
    redactions: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id", "status"] }])
