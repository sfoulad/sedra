import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { appRoute } from "../_route"
import { APP_ACCESS_MODULE } from "../../../../modules/app-access"
import { TENANT_MODULE } from "../../../../modules/tenant"
import { FouladError } from "../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../lib/foulad/pipeline"
import { assertQaActorMayAct } from "../../../../lib/foulad/qa-scope"
import { includeTestParam, pendingApplicationsSplit } from "../../../../lib/foulad/production-metrics"

/**
 * GET /foulad/app/applications — my applications (waiting-list status). pending_in_queue counts production applications
 * only (QA applications are not in the real queue); a platform admin may pass include_test=1 to count them too.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const rows = await (req.scope as any).resolve(APP_ACCESS_MODULE).listVendorApplications({ applicant_user_id: ctx!.actor.id }, { take: 20, order: { created_at: "DESC" } })
  const split = await pendingApplicationsSplit(req.scope)
  const includeTest = ctx!.actor.platformAdmin === true && includeTestParam((req.query as any)?.include_test)
  // `result` is projected: the internal claim and notice markers are never shown to the applicant.
  return { applications: rows.map((r: any) => (r?.result && typeof r.result === "object" ? { ...r, result: (({ approval_claim, notices_pending, notices_taken_at, ...rest }: any) => rest)(r.result) } : r)), pending_in_queue: split.production.pending + (includeTest ? split.qa.pending : 0) }
})

const Body = z.object({
  kind: z.enum(["own_store", "marketplace_vendor"]),
  marketplace: z.string().max(80).optional().describe("Marketplace handle or id (required for marketplace_vendor)"),
  business_name: z.string().min(2).max(120),
  business_name_ar: z.string().max(120).optional(),
  category: z.string().max(80).optional(),
  description: z.string().max(2000).optional(),
  phone: z.string().regex(/^\+?[0-9 ]{6,20}$/).optional(),
  website: z.url().max(200).optional(),
  instagram: z.string().max(60).optional(),
  commercial_registration: z.string().max(40).optional().describe("Bahrain CR number"),
}).strict()

/** POST /foulad/app/applications — join the waiting list to sell on Sedra. */
export const POST = appRoute({ limit: 10, body: Body }, async (req, b, ctx) => {
  const access = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const [open] = await access.listVendorApplications({ applicant_user_id: ctx!.actor.id, status: "pending" }, { take: 1 })
  if (open) throw new FouladError("conflict", "You already have a pending application")
  let target: string | null = null
  if (b.kind === "marketplace_vendor") {
    const t = b.marketplace ? await resolveTenant(req.scope, b.marketplace) : null
    if (!t || t.mode !== "marketplace" || t.status !== "active" || t.settings?.accepting_vendors === false) throw new FouladError("invalid_input", "Choose a marketplace that is accepting vendors")
    // QA scope (qa-scope.ts): a QA session or test identity applies only to a QA marketplace (403 qa_credential_scope).
    await assertQaActorMayAct(req.scope, ctx!.actor, t, "applications.create")
    target = t.id
  }
  const [u] = await (req.scope as any).resolve(Modules.USER).listUsers({ id: ctx!.actor.id }, { take: 1 })
  const { marketplace, ...fields } = b
  const app = await access.createVendorApplications({ ...fields, applicant_user_id: ctx!.actor.id, applicant_email: u?.email?.endsWith(".invalid") ? null : u?.email ?? null, target_tenant_id: target, status: "pending" })
  await (req.scope as any).resolve(Modules.EVENT_BUS).emit({ name: "foulad.application.created", data: { id: app.id, business_name: app.business_name, kind: app.kind } }).catch(() => undefined)
  void TENANT_MODULE
  return { application: app }
})
