import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/** POST …/website/schedule/cancel { idempotency_key? } — cancel the scheduled publish (website.schedule.cancel; managers). */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => runCap(req, ctx, "website.schedule.cancel", {}, { write: true, key: typeof b?.idempotency_key === "string" ? b.idempotency_key : undefined }))
