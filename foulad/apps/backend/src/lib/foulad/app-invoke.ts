import crypto from "crypto"
import "./capabilities"
import { invoke } from "./pipeline"
import { FouladError } from "./errors"
import type { AppCtx } from "../../api/foulad/app/_route"

/**
 * Runs a capability for an app route as the signed-in person (same permission checks, idempotency, dry_run and audit
 * as every other channel). Writes take the client's idempotency_key (one UUID per user action, reused on retry); a
 * missing key gets a fresh one. Errors keep the standard envelope with details.reason.
 */
export async function invokeForApp(req: any, ctx: AppCtx, capability: string, input: Record<string, unknown>, body: any = {}) {
  const key = typeof body?.idempotency_key === "string" ? body.idempotency_key : `app-${crypto.randomUUID()}`
  const r: any = await invoke(req.scope, ctx.actor, { capability, tenant: req.params.tenant, input, idempotency_key: key, dry_run: body?.dry_run === true, reason: typeof body?.reason === "string" ? body.reason.slice(0, 300) : undefined }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  if (r.status === "success" || r.status === "replayed") return r.data
  return { status: r.status, ...(r.approval_id ? { approval_id: r.approval_id } : {}), ...r.data }
}

/** Removes the transport fields from a write body, leaving the capability input. */
export const inputOf = (body: any) => { const { idempotency_key: _k, dry_run: _d, ...rest } = body ?? {}; return rest }
