import "../../../lib/foulad/capabilities"
import { invoke } from "../../../lib/foulad/pipeline"
import { FouladError } from "../../../lib/foulad/errors"

/** Runs a governed capability for an app route (same permissions, validation, audit and errors as MCP). */
export async function runCap(req: any, ctx: any, capability: string, input: any = {}, opts: { write?: boolean; key?: string } = {}) {
  const r: any = await invoke(req.scope, ctx.actor, {
    capability, tenant: req.params.tenant, input,
    ...(opts.write ? { idempotency_key: opts.key ?? `${capability}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` } : {}),
  }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  if (r.status === "pending_approval") return { status: "pending_approval", approval_id: r.approval_id, ...r.data }
  return r.data
}

/** Idempotency key of an app write: the Idempotency-Key header, else body.idempotency_key (a UUID per user action, reused on retry). */
export function appWriteKey(req: any, body: any, prefix: string): { key?: string; input: any } {
  const { idempotency_key, ...input } = body ?? {}
  const h = req.headers?.["idempotency-key"]
  const k = typeof h === "string" && h ? h : typeof idempotency_key === "string" && idempotency_key ? idempotency_key : undefined
  return { key: k ? `${prefix}-${k.slice(0, 100)}` : undefined, input }
}
