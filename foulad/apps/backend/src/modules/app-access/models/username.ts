import { model } from "@medusajs/framework/utils"

/**
 * A platform username (Helpdesk H3). `key` is the folded form used for uniqueness; `username` is as entered.
 * A released name keeps its row (owner_id null) until `held_until`, so nobody else can take it for 30 days.
 */
export const Username = model
  .define("foulad_username", {
    id: model.id({ prefix: "unm" }).primaryKey(),
    key: model.text(),
    username: model.text(),
    owner_type: model.enum(["person", "customer"]),
    owner_id: model.text().nullable(),
    previous_owner_id: model.text().nullable(),
    discoverable: model.boolean().default(true),
    claimed_at: model.dateTime(),
    held_until: model.dateTime().nullable(),
  })
  .indexes([
    { on: ["key"], unique: true },
    { on: ["owner_type", "owner_id"] },
  ])
