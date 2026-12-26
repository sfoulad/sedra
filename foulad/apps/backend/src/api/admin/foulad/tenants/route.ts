import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { sendError } from "../../../../lib/foulad/http"
import { FouladError } from "../../../../lib/foulad/errors"
import { provisionTenant } from "../../../../lib/foulad/provision"
import { TENANT_MODULE } from "../../../../modules/tenant"
import { scanUnsafe } from "../../../../lib/foulad/apple-fm/safety"
import { contentError, readabilityIssues } from "../../../../lib/foulad/website-content"
import { adminActor, requirePlatformAdmin } from "../_helpers"

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    const rows = await (req.scope as any).resolve(TENANT_MODULE).listTenants(actor.platformAdmin ? {} : { id: Object.keys(actor.memberships) }, { take: 200 })
    res.json({ tenants: rows })
  } catch (e) {
    sendError(res, e)
  }
}

const Body = z.object({
  handle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40),
  name: z.string().min(1).max(120),
  default_locale: z.enum(["en", "ar"]).default("en"),
  theme: z.record(z.string(), z.any()).optional(),
  content: z.record(z.string(), z.any()).optional(),
  domains: z.array(z.string().max(253)).max(20).optional(),
}).strict()

/** POST /admin/foulad/tenants — platform admins provision a new isolated business. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    const parsed = Body.safeParse(req.body)
    if (!parsed.success) throw new FouladError("invalid_input", "Invalid tenant", z.treeifyError(parsed.error))
    const issues = [...scanUnsafe({ theme: parsed.data.theme, content: parsed.data.content }), ...readabilityIssues(parsed.data.theme?.colors)]
    if (issues.length) throw contentError(issues)
    const r = await provisionTenant(req.scope, parsed.data)
    if (!r.created) throw new FouladError("conflict", "Tenant handle already exists")
    res.status(201).json(r)
  } catch (e) {
    sendError(res, e)
  }
}
