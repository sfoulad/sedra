import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** POST …/website/changes/accept (website.changes.accept; managers). The body is the capability input; Idempotency-Key header or idempotency_key. */
export const POST = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "website-changes-accept")
  return runCap(req, ctx, "website.changes.accept", input, { write: true, key })
})
