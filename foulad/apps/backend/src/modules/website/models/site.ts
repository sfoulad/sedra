import { model } from "@medusajs/framework/utils"

/** A business's website: theme, editable draft and the currently published configuration. */
export const Website = model.define("foulad_website", {
  id: model.id({ prefix: "site" }).primaryKey(),
  tenant_id: model.text().unique(),
  theme_id: model.text(),
  theme_version: model.number().default(1),
  draft: model.json(),
  published: model.json().nullable(),
  published_version: model.number().default(0),
  published_at: model.dateTime().nullable(),
  preview_token_hash: model.text().nullable(),
  preview_expires_at: model.dateTime().nullable(),
  /** Free default address: https://sedra.one/<address>. Unique across businesses. */
  address: model.text().unique().nullable(),
  /** Earlier addresses that now redirect (301) to the current one. */
  address_aliases: model.json().nullable(),
  /** Who last changed the draft ({ type, id, name, at, channel }), so the team can review AI-made drafts. */
  draft_changed_by: model.json().nullable(),
  /** What the current preview token shows ({ theme_id?, theme_version? }); null shows the draft as it is. */
  preview_params: model.json().nullable(),
  /**
   * When the published website was taken offline (website.unpublish); null while it is live or was never published.
   * The published configuration, its version, the draft and the version history are kept as they are, so bringing
   * the website back (website.republish) shows exactly the last published version again.
   */
  unpublished_at: model.dateTime().nullable(),
  /** Who took it offline ("user:<id>", or the requester of an approved assistant request "api_client:<id>"). */
  unpublished_by: model.text().nullable(),
})
