import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { getSite, publish, updateDraft } from "./website"
import { professionalDraft } from "./website-templates"
import { insertMigrationAudit } from "./migration-audit"

type C = any

export const MARKET_THEME_APPROVAL = "owner request 2026-12-05"
const ACTOR = "system:owner_request"

/**
 * Moves a marketplace's website to the Sedra theme and publishes it (the owner's request of 2026-12-05 for the Sedra
 * Marketplace, which has no app path to its website yet). Same steps a manager takes in the app: website.apply_template
 * (theme sedra, built from the marketplace's real data) and website.publish. Only a business in marketplace mode; a
 * website already live on the Sedra theme is left as it is. The previous published version stays in the history,
 * so it can be restored with a rollback. One audit row.
 */
export async function applySedraThemeToMarketplace(c: C, handle: string) {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ handle }, { take: 1 })
  if (!t) return { status: "skipped", reason: "not_found" as const }
  if (t.mode !== "marketplace") return { status: "skipped", reason: "not_a_marketplace" as const }
  const before = await getSite(c, t.id)
  if (before.theme_id === "sedra" && before.published && !before.unpublished_at) return { status: "skipped", reason: "already_live_on_sedra" as const }
  const p = await professionalDraft(c, t.id, { theme_id: "sedra" })
  await updateDraft(c, t.id, p.draft as any, p.theme_id, undefined, { type: "system", id: "owner_request", name: null, channel: "admin" } as any)
  const r = await publish(c, t.id, ACTOR, "Sedra theme (owner request 2026-12-05)")
  await insertMigrationAudit(c.resolve(ContainerRegistrationKeys.PG_CONNECTION), {
    actor_id: "owner_request", tenant_id: t.id, capability: "website.publish", action_class: "sensitive", channel: "admin",
    input_redacted: { theme_id: "sedra", approval: MARKET_THEME_APPROVAL },
    result_summary: { published_version: r.version, previous_theme_id: before.theme_id, previous_version: before.published_version ?? null },
  })
  return { status: "published", tenant_id: t.id, published_version: r.version, previous_theme_id: before.theme_id }
}
