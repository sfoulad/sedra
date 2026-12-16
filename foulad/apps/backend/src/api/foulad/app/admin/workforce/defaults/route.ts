import { z } from "zod"
import { appRoute } from "../../../_route"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { WORKFORCE_DEFAULT_SKILLS, WORKFORCE_DEFAULTS_VERSION, applyWorkforceDefaultsTo, defaultSource } from "../../../../../../lib/foulad/workforce/defaults"

/**
 * GET /sedra/app/admin/workforce/defaults — the code-defined default skill configuration (version, source label and, per
 * skill, its safe/sensitive classification, default and reason). Platform administrators only.
 */
export const GET = appRoute({ superAdmin: true }, async () => ({ version: WORKFORCE_DEFAULTS_VERSION, source: defaultSource(), skills: WORKFORCE_DEFAULT_SKILLS }))

/**
 * POST /sedra/app/admin/workforce/defaults { mode: "preview" | "apply", handles?: string[] (1-50 exact handles), all?: true }
 * — applies the default skill configuration (lib/foulad/workforce/defaults.ts) to the named businesses, or to every
 * business with `all: true`. Exactly one of handles / all is required, and `mode` has no default, so an apply is always
 * deliberate. Idempotent and never overwrites: a skill that already has a stored setting (a manager's choice or an earlier
 * default) is kept as it is; only missing settings are created, with source "default vN". `preview` writes nothing.
 * Every call is audited (workforce.defaults.apply), and each created setting also gets a continuity-log row. Platform
 * administrators only; not offered to MCP (platform administration).
 */
export const POST = appRoute(
  {
    superAdmin: true, limit: 20,
    body: z.object({ mode: z.enum(["preview", "apply"]), handles: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40)).min(1).max(50).optional(), all: z.literal(true).optional() }).strict()
      .refine((b) => (b.handles ? 1 : 0) + (b.all ? 1 : 0) === 1, { message: "Give exactly one of handles or all" }),
  },
  async (req, b, ctx) => {
    if (!b.handles && !b.all) throw new FouladError("invalid_input", "Give exactly one of handles or all")
    const r = await applyWorkforceDefaultsTo(req.scope, b.handles ? { handles: b.handles } : { all: true }, { mode: b.mode, actorId: ctx!.actor.id })
    await audit(req.scope, ctx!.actor, null, "workforce.defaults.apply", b.mode === "apply" ? "write" : "read", b, { mode: r.mode, version: r.defaults_version, skipped: (r as any).skipped ?? null, totals: (r as any).totals ?? null, not_found: r.not_found })
    return r
  }
)
