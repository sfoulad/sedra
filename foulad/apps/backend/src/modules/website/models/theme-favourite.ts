import { model } from "@medusajs/framework/utils"

/** A person's favourite theme in the Theme Store (per business). Unique on business, person and theme. */
export const ThemeFavourite = model.define("foulad_theme_favourite", {
  id: model.id({ prefix: "thfav" }).primaryKey(),
  tenant_id: model.text().index(),
  user_id: model.text(),
  theme_id: model.text(),
}).indexes([{ on: ["tenant_id", "user_id", "theme_id"], unique: true, where: "deleted_at IS NULL" }])
