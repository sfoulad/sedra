import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { sendError } from "../../../../../lib/foulad/http"
import { FouladError } from "../../../../../lib/foulad/errors"
import { audit } from "../../../../../lib/foulad/admin-audit"
import { WORKFORCE_DEFAULT_SKILLS, WORKFORCE_DEFAULTS_VERSION, applyWorkforceDefaultsTo, defaultSource } from "../../../../../lib/foulad/workforce/defaults"
import { adminActor, requirePlatformAdmin } from "../../_helpers"

/**
 * Admin dashboard (Sedra page, Workforce tab) for the workforce default skills. Same behaviour, limits and audit as
 * POST /sedra/app/admin/workforce/defaults: platform administrators only, named businesses only (no "all" from the
 * dashboard), idempotent and never overwriting a stored setting; preview writes nothing.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    res.json({ version: WORKFORCE_DEFAULTS_VERSION, source: defaultSource(), skills: WORKFORCE_DEFAULT_SKILLS })
  } catch (e) {
    sendError(res, e)
  }
}

const Body = z.object({ mode: z.enum(["preview", "apply"]), handles: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40)).min(1).max(50) }).strict()

export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    const parsed = Body.safeParse(req.body)
    if (!parsed.success) throw new FouladError("invalid_input", "Choose preview or apply and at least one business", z.treeifyError(parsed.error))
    const b = parsed.data
    const r = await applyWorkforceDefaultsTo(req.scope, { handles: b.handles }, { mode: b.mode, actorId: actor.id })
    await audit(req.scope, actor, null, "workforce.defaults.apply", b.mode === "apply" ? "write" : "read", b, { mode: r.mode, version: r.defaults_version, skipped: (r as any).skipped ?? null, totals: (r as any).totals ?? null, not_found: r.not_found })
    res.json(r)
  } catch (e) {
    sendError(res, e)
  }
}
