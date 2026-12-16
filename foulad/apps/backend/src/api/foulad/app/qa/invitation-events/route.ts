import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { appRoute } from "../../_route"
import { qaReviewer } from "../../../../../lib/foulad/onboarding/qa"
import { FouladError } from "../../../../../lib/foulad/errors"

/**
 * GET /sedra/app/qa/invitation-events?email=qa-sedra-…@example.com — the audit trail (created, used, expired,
 * revoked) of one reserved QA identity's registration invitations. QA reviewer only; reserved QA identities only;
 * no codes (they are never logged).
 */
const QA_EMAIL = /^qa-sedra-[a-z0-9-]{1,60}@example\.com$/

export const GET = appRoute({}, async (req, _b, ctx) => {
  await qaReviewer(req.scope, ctx!.actor)
  const email = String((req.query as any).email ?? "").toLowerCase()
  if (!QA_EMAIL.test(email)) throw new FouladError("forbidden", "Only reserved QA identities (qa-sedra-*@example.com)", { reason: "qa_identity_only" })
  const pg = (req.scope as any).resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`select capability, actor_type, actor_id, input_redacted, created_at from foulad_audit_log
     where capability like 'onboarding.registration_invitation.%' and deleted_at is null
       and (input_redacted->>'email' = ? or jsonb_exists(coalesce(input_redacted->'emails', '[]'::jsonb), ?))
     order by created_at desc limit 200`, [email, email])
  // Expiry (and other multi-identity) events list invitations of several emails: only the requested identity's ids are shown.
  const multi = (r.rows ?? []).filter((x: any) => Array.isArray(x.input_redacted?.emails)).flatMap((x: any) => x.input_redacted?.invitation_ids ?? [])
  const mine = new Set<string>()
  if (multi.length) {
    const q = await pg.raw(`select id from foulad_registration_invitation where id = any(?) and lower(email) = ?`, [[...new Set(multi)], email])
    for (const row of q.rows ?? []) mine.add(row.id)
  }
  return {
    email,
    // Newest first, so the limit keeps the latest events.
    events: (r.rows ?? []).map((x: any) => ({
      event: String(x.capability).split(".").pop(), at: x.created_at,
      actor: x.actor_type === "system" ? "system" : String(x.actor_id).startsWith("qa_reviewer:") ? "qa_reviewer" : "user",
      invitation_ids: Array.isArray(x.input_redacted?.emails)
        ? (x.input_redacted?.invitation_ids ?? []).filter((id: string) => mine.has(id))
        : x.input_redacted?.invitation_ids ?? (x.input_redacted?.invitation_id ? [x.input_redacted.invitation_id] : []),
      via: x.input_redacted?.via ?? null,
    })),
  }
})
