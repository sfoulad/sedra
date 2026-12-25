import "../../../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../../../_route"
import { invoke } from "../../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/** POST …/website/draft/discard — revert the draft to the published website (website.discard_draft; managers). Optional body: change_id with if_revision undoes one change only. */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const r: any = await invoke(req.scope, ctx!.actor, { capability: "website.discard_draft", tenant: req.params.tenant, input: { ...(b?.change_id !== undefined ? { change_id: b.change_id } : {}), ...(b?.if_revision !== undefined ? { if_revision: b.if_revision } : {}) }, idempotency_key: typeof b?.idempotency_key === "string" ? b.idempotency_key : `discard-${Date.now()}-${Math.random().toString(36).slice(2)}` }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
})
