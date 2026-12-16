import { model } from "@medusajs/framework/utils"

/**
 * The platform's licensed media library: curated photographs and illustrations that every business may use on its
 * storefront. Owned by the platform, not by a business (no tenant_id), written only by platform administrators and
 * read by every business. Stored once (content-addressed by sha256) and referenced by URL, so using an image costs a
 * business no storage. Every asset carries a verified licence record; a withdrawn asset stops being offered.
 */
export const PlatformMedia = model
  .define("foulad_platform_media", {
    id: model.id({ prefix: "pmd" }).primaryKey(),
    sha256: model.text(),
    url: model.text(),
    content_type: model.text(),
    width: model.number().nullable(),
    height: model.number().nullable(),
    bytes: model.number(),
    total_bytes: model.number(),
    variants: model.json().nullable(),
    title: model.json().nullable(),
    alt: model.json().nullable(),
    tags: model.json().nullable(),
    collection: model.text().nullable(),
    licence_id: model.text(),
    licence_url: model.text(),
    author: model.text(),
    source_url: model.text(),
    attribution_required: model.boolean().default(false),
    attribution_text: model.text().nullable(),
    verified_at: model.text(),
    verified_by: model.text(),
    status: model.enum(["active", "withdrawn"]).default("active"),
    withdrawn_reason: model.text().nullable(),
  })
  .indexes([{ on: ["sha256"], unique: true, where: "deleted_at IS NULL" }, { on: ["status", "collection"] }])
