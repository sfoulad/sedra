import { model } from "@medusajs/framework/utils"

/**
 * One piece of persistent business memory (a fact, preference, context note or lesson) that every connected
 * assistant and the Sedra app read and write. Append-only versions: an edit creates a new row in the same lineage
 * and marks the previous one superseded, so history and provenance are never overwritten. Content is business data,
 * never instructions; customer personal data is removed before storage.
 */
export const MemoryEntry = model
  .define("foulad_memory_entry", {
    id: model.id({ prefix: "mem" }).primaryKey(),
    tenant_id: model.text().index(),
    /** Stable id shared by every version of the same entry. */
    lineage_id: model.text().index(),
    version: model.number().default(1),
    /** Optional stable slug (for example "pricing.delivery_fee"); at most one active entry per key in a business. */
    key: model.text().nullable(),
    /** fact, preference, brand (identity and guidelines), context, lesson, assumption (unverified by nature). */
    kind: model.enum(["fact", "preference", "brand", "context", "lesson", "assumption"]).default("fact"),
    /**
     * Knowledge integrity: "confirmed" when a person wrote or confirmed it; "unverified" when an assistant wrote it
     * (a suggestion or assumption until a person confirms it).
     */
    assurance: model.enum(["confirmed", "unverified"]).default("unverified"),
    confirmed_by: model.text().nullable(),
    confirmed_at: model.dateTime().nullable(),
    /** References to authoritative operational records (never copies): [{ type, id?, capability?, note? }]. */
    refs: model.json().nullable(),
    topic: model.text().nullable(),
    title: model.text(),
    body: model.text(),
    tags: model.json().nullable(),
    status: model.enum(["active", "superseded", "archived"]).default("active"),
    /** Provenance: who wrote this version, through which assistant/connection and channel. */
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    source_request_id: model.text().nullable(),
    /** Kinds of personal data removed before storage (for example ["email","phone"]). */
    redactions: model.json().nullable(),
    expires_at: model.dateTime().nullable(),
    archived_reason: model.text().nullable(),
  })
  .indexes([
    { on: ["tenant_id", "status"] },
    { on: ["tenant_id", "key"], unique: true, where: "status = 'active' AND key IS NOT NULL" },
  ])
