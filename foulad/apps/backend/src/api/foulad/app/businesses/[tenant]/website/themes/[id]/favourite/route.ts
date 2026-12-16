import { appRoute } from "../../../../../../_route"
import { runCap } from "../../../../../../_cap"

const key = (b: any) => (typeof b?.idempotency_key === "string" ? b.idempotency_key : undefined)

/** PUT …/website/themes/:id/favourite { idempotency_key? } — add to the person's favourites (idempotent; members). */
export const PUT = appRoute({ limit: 60 }, async (req, b, ctx) => runCap(req, ctx, "website.themes.favourite", { theme_id: String(req.params.id), favourite: true }, { write: true, key: key(b) }))

/** DELETE …/website/themes/:id/favourite — remove from the person's favourites (idempotent; members). */
export const DELETE = appRoute({ limit: 60 }, async (req, b, ctx) => runCap(req, ctx, "website.themes.favourite", { theme_id: String(req.params.id), favourite: false }, { write: true, key: key(b) ?? (typeof (req.query as any)?.idempotency_key === "string" ? (req.query as any).idempotency_key : undefined) }))
