import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** POST …/website/changes/discard (website.changes.discard; managers). The body is the capability input; Idempotency-Key header or idempotency_key. */
export const POST = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "website-changes-discard")
  return runCap(req, ctx, "website.changes.discard", input, { write: true, key })
})
