import { z } from "zod"
import { appRoute } from "../../_route"
import { businessViewer, helpdeskKey, idempotent, uploadAttachment } from "../../../../../lib/foulad/helpdesk"
import { resolveTenant } from "../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../lib/foulad/errors"

const Body = z.object({ filename: z.string().max(200).optional(), content_type: z.string().max(100).optional(), data_base64: z.string().max(14_000_000) }).strict()

/** POST /sedra/app/helpdesk/attachments?tenant_id= {filename, content_type, data_base64} — upload a file to attach (support.reply; 10 MB). */
export const POST = appRoute({ body: Body, limit: 30 }, async (req: any, b, ctx) => {
  const ref = typeof req.query?.tenant_id === "string" ? req.query.tenant_id : ""
  if (!ref) throw new FouladError("invalid_input", "tenant_id is required", { reason: "business_context_required" })
  const t = await resolveTenant(req.scope, ref)
  if (!t) throw new FouladError("not_found", "Business not found")
  const v = await businessViewer(req.scope, ctx!.actor, t.id)
  return idempotent(req.scope, ctx!.actor, helpdeskKey(req, null), "attachments.upload", { tenant_id: t.id, b }, () => uploadAttachment(req.scope, v, b))
})
