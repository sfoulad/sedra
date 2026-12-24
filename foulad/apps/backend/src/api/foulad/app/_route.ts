import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { appActor } from "../../../lib/foulad/app-auth"
import { FouladError } from "../../../lib/foulad/errors"
import { sendError } from "../../../lib/foulad/http"
import { rateLimit } from "../../../lib/foulad/rate-limit"
import { withRequestContext, type Actor } from "../../../lib/foulad/authz"
import { clientIp } from "../../../lib/foulad/client-ip"
import { looksLikeApiCredential } from "../../../lib/foulad/merchant-only"
import { audit } from "../../../lib/foulad/admin-audit"
import { resolveTenant } from "../../../lib/foulad/pipeline"
import { applyActAs } from "../../../lib/foulad/act-as"

/** One audit row per platform administration request: who, which route, and which business it names (if any). */
async function auditPlatformAccess(req: MedusaRequest, actor: Actor) {
  const q = (req.query ?? {}) as Record<string, any>
  const p = ((req as any).params ?? {}) as Record<string, any>
  const ref = p.tenant ?? p.tenant_id ?? q.tenant ?? q.tenant_id ?? null
  let tenantId: string | null = null
  if (typeof ref === "string" && ref) {
    const t = await resolveTenant(req.scope, ref).catch(() => null)
    tenantId = t?.id ?? null
  }
  await audit(req.scope, actor, tenantId, "platform.admin_access", req.method === "GET" ? "read" : "write", { method: req.method, path: req.path, tenant: ref, params: p }, {})
}

export type AppCtx = { actor: Actor; sessionId: string }

/** Wraps an app endpoint: per-IP rate limit, optional session auth, Zod body validation, uniform errors. */
export function appRoute<T extends z.ZodTypeAny>(
  opts: { auth?: boolean; body?: T; superAdmin?: boolean; limit?: number; allowDeleted?: boolean },
  fn: (req: MedusaRequest, body: z.infer<T>, ctx: AppCtx | null, res: MedusaResponse) => Promise<any>
) {
  return async (req: MedusaRequest, res: MedusaResponse) => {
    try {
      const ip = clientIp(req as any)
      const rl = rateLimit(`app:${req.path}:${ip}`, opts.limit ?? 120)
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((rl.retryAfterMs ?? 60_000) / 1000))))
        throw new FouladError("rate_limited", "Too many requests", { retry_after_ms: rl.retryAfterMs ?? 60_000, limit: opts.limit ?? 120, window_seconds: 60, per: "ip_and_endpoint" })
      }
      let ctx: AppCtx | null = null
      if (opts.auth !== false) {
        // ADR 0015: the Sedra app API, including every /sedra/app/admin/* route, is for people. API client and AI
        // connection credentials (what MCP carries) are refused outright, before any session lookup.
        if (looksLikeApiCredential(req.headers.authorization)) throw new FouladError("forbidden", "API and AI connection credentials cannot use the Sedra app API", { reason: "api_credential_not_allowed" })
        ctx = await appActor(req.scope, req.headers.authorization, { allowDeleted: opts.allowDeleted === true })
        // Merchant routes run in the merchant context for everyone; only platform administration routes (superAdmin)
        // get platform powers, and every such request is audited (docs/security-standards.md "Tenant authorization").
        ctx = { ...ctx, actor: withRequestContext(ctx.actor, req.headers as any, req.query as any, { platform: opts.superAdmin === true }) }
        // "Act as Business": merchant routes only. A valid X-Sedra-Act-As grant gives manager access to its one business.
        if (!opts.superAdmin) ctx = { ...ctx, actor: await applyActAs(req.scope, ctx.actor, req.headers as any, ctx.sessionId) }
        if (opts.superAdmin && !ctx.actor.platformAdmin) throw new FouladError("forbidden", "Super admin only")
        if (opts.superAdmin) await auditPlatformAccess(req, ctx.actor)
      }
      let body: any = req.body ?? {}
      if (opts.body) {
        const p = opts.body.safeParse(body)
        if (!p.success) throw new FouladError("invalid_input", "Invalid request", z.treeifyError(p.error))
        body = p.data
      }
      res.setHeader("Cache-Control", "no-store")
      const out = await fn(req, body, ctx, res)
      // A handler that sends its own response (for example a file download) has already responded.
      if (!res.headersSent) res.json(out)
    } catch (e) {
      sendError(res, e)
    }
  }
}
