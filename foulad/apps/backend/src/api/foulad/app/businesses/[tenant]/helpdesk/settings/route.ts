import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/** GET …/helpdesk/settings — Maryam's setting for customer conversations (support.view). */
export const GET = appRoute({}, async (req: any, _b, ctx) => runCap(req, ctx, "support.settings.get", {}))

/** POST …/helpdesk/settings {ai?: off | draft | auto, auto_resolve_categories?} — support.manage; automatic answers are the owner's decision. */
export const POST = appRoute({ limit: 20 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-settings")
  return runCap(req, ctx, "support.settings.set", input, { write: true, key })
})
