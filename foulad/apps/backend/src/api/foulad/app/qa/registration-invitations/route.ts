import { z } from "zod"
import { appRoute } from "../../_route"
import { qaReviewer } from "../../../../../lib/foulad/onboarding/qa"
import { issueQaInvitations, QA_INVITATION_DAYS, QA_INVITATIONS_PER_EMAIL } from "../../../../../lib/foulad/onboarding/invitations"
import { isTestEmail } from "../../../../../lib/foulad/test-accounts"
import { FouladError } from "../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/qa/registration-invitations { email, count? } — explicitly authorized QA reviewers only (policy
 * qa_reviewers). Issues email-bound registration invitations for RESERVED QA identities only (qa-sedra-*@example.com),
 * so production acceptance runs can use fresh identities. No code is returned or stored in clear; the invitation
 * applies when that verified email signs in. Limits hold under concurrent requests (serialised in the database):
 * 5 per identity, 50 unused QA invitations in total. Expiring in 7 days. Created, used, expired and revoked events
 * are audited.
 */
const QA_EMAIL = /^qa-sedra-[a-z0-9-]{1,60}@example\.com$/
export const POST = appRoute({ limit: 20, body: z.object({ email: z.string().max(120), count: z.number().int().min(1).max(QA_INVITATIONS_PER_EMAIL).optional() }).strict() }, async (req, b, ctx) => {
  const reviewer = await qaReviewer(req.scope, ctx!.actor)
  const email = b.email.toLowerCase()
  if (!QA_EMAIL.test(email) || !isTestEmail(email)) throw new FouladError("forbidden", "Only reserved QA identities (qa-sedra-*@example.com)", { reason: "qa_identity_only" })
  const r = await issueQaInvitations(req.scope, `qa_reviewer:${reviewer.id}`, email, b.count ?? 1)
  return { email, issued: r.ids.length, total: r.total, expires_in_days: QA_INVITATION_DAYS, applies: "automatically when this verified email signs in" }
})
