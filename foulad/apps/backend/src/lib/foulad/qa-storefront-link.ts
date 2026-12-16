import { WEBSITE_MODULE } from "../../modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { resolveTenant } from "./pipeline"
import { isFlaggedTestBusiness } from "./production-metrics"
import { qaReviewer } from "./onboarding/qa"
import { addressUrl } from "./website-address"
import { jwtSecretOf } from "./qa-context"
import { issueQaLinkToken, QA_LINK_DEFAULT_TTL_S } from "./qa-link"
import type { Actor } from "./authz"

/**
 * Issues a private QA storefront link for ONE test business (qa-link.ts). Allowed for a platform administrator (outside the merchant
 * context), a QA session or confined developer session, or a QA reviewer (policy qa_reviewers); everyone else is refused. The business
 * must carry `settings.test_business === true`: a real business looks like "not found", exactly as for QA reviewers elsewhere
 * (qaTenant). Nothing is stored and nobody is notified; the token is shown once and is never logged (the audit row records who, which
 * business and the lifetime).
 */
type C = any

export async function mayIssueQaLink(c: C, actor: Actor): Promise<"platform_admin" | "qa_identity" | "qa_reviewer"> {
  if (actor.type === "user" && actor.platformAdmin) return "platform_admin"
  if (actor.qaSession === true || actor.testConfined === true || actor.devSession === true) return "qa_identity"
  await qaReviewer(c, actor).catch(() => { throw new FouladError("forbidden", "QA storefront links are for platform administrators and QA identities", { reason: "qa_link_not_allowed" }) })
  return "qa_reviewer"
}

export async function issueQaStorefrontLink(c: C, actor: Actor, input: { business: string; ttl_minutes?: number }) {
  const via = await mayIssueQaLink(c, actor)
  const t = await resolveTenant(c, input.business)
  if (!t || !isFlaggedTestBusiness(t) || t.status !== "active") throw new FouladError("not_found", "Test business not found")
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: t.id }, { take: 1 })
  if (!site?.address) throw new FouladError("conflict", "This test business has no sedra.one address yet", { reason: "qa_link_no_address" })
  const secret = jwtSecretOf(c)
  if (!secret) throw new FouladError("unavailable", "QA links are not available right now")
  const ttl = Math.round((input.ttl_minutes ?? QA_LINK_DEFAULT_TTL_S / 60) * 60)
  const { token, expires_at } = issueQaLinkToken(secret, t.id, ttl)
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: "user", actor_id: actor.id, tenant_id: t.id, capability: "qa.storefront_link.issued", action_class: "write", status: "success", channel: "app.qa",
    input_redacted: { via, ttl_seconds: ttl, expires_at }, result_summary: null, duration_ms: 0,
  }).catch(() => undefined)
  return {
    business: { id: t.id, handle: t.handle, name: t.name },
    url: `${addressUrl(site.address)}?qa=${token}`,
    expires_at,
    notes: ["Open on the phone; the link sets a private cookie and redirects to the clean address.", "Private: never indexed, never cached, opens only this test business, expires at expires_at.", "Sign in with a Firebase test number only (no SMS is sent); pay with cash on delivery or the sandbox."],
  }
}
