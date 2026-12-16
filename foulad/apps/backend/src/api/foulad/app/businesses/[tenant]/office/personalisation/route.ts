import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/** Language of the resolved name: ?lang=en|ar, else the first of Accept-Language, else English. */
const langOf = (req: any) => {
  const q = String(req.query?.lang ?? "").toLowerCase()
  if (q === "ar" || q === "en") return q
  return String(req.headers?.["accept-language"] ?? "").toLowerCase().startsWith("ar") ? "ar" : "en"
}

/**
 * GET /sedra/app/businesses/:tenant/office/personalisation — the six specialists' identities (key, specialist_id,
 * role, default name, merchant display name, resolved name, look) plus `revision`. Viewer and above; every plan; not AI.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "office.personalisation.get", { lang: langOf(req) }))
/**
 * POST … { if_revision, specialists?: { [key]: { display_name?, palette? } | null }, seasonal_decorations? } — managers
 * and owners (people only). 409 revision_mismatch when if_revision is stale.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => runCap(req, ctx, "office.personalisation.set", { lang: langOf(req), ...(b ?? {}) }, { write: true }))
