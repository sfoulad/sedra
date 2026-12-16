import { z } from "zod"
import { appRoute } from "../../_route"
import { lookupRegistration } from "../../../../../lib/foulad/onboarding/business-registry"
import { isTestIdentity } from "../../../../../lib/foulad/onboarding/provisioning"

/**
 * POST /sedra/app/onboarding/registry-lookup — look up a registration in the official registry through Sedra Core
 * (prefill only; a lookup never proves ownership). outcome: found | not_found | unavailable | manual_only. Several
 * branches can be returned for one registration number. Test identities never consume paid provider lookups.
 */
export const POST = appRoute({
  limit: 20,
  body: z.object({ country: z.string().regex(/^[a-z]{2}$/), licence_type: z.string().max(40), registration_number: z.string().max(30), branch_number: z.string().max(4).optional() }).strict(),
}, async (req, b, ctx) => lookupRegistration(req.scope, b, ctx!.actor.id, { noPaid: await isTestIdentity(req.scope, ctx!.actor.id) }))
