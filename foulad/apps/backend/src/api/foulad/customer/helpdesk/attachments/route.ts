import { z } from "zod"
import { route } from "../../_lib"
import { customerViewer, helpdeskKey, idempotent, uploadAttachment } from "../../../../../lib/foulad/helpdesk"

const Body = z.object({ filename: z.string().max(200).optional(), content_type: z.string().max(100).optional(), data_base64: z.string().max(14_000_000) }).strict()

/** POST /sedra/customer/helpdesk/attachments {filename, content_type, data_base64} — upload a photo or PDF to attach (10 MB; Idempotency-Key). */
export const POST = route({ limit: 20, body: Body, stepUp: "history" }, async (req: any, b, id, tenant) => {
  const v = customerViewer(id!, tenant)
  return idempotent(req.scope, v.actor, helpdeskKey(req, null), "customer.attachments.upload", { tenant, b }, () => uploadAttachment(req.scope, v, b))
})
