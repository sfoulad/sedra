import crypto from "crypto"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { hashInviteCode } from "../invites"

/**
 * Registration invitation lifecycle shared by Platform Admin and QA invitations: atomic issue (QA limits hold under
 * concurrent requests), atomic single use, and expiry. Every event (created, used, expired, revoked) is written to
 * the audit log with the invitation ids, the email and the acting identity. Codes are never logged.
 */
type C = any

/** Per QA identity, and across all QA identities (pending + used), so repeated runs cannot pile up invitations. */
export const QA_INVITATIONS_PER_EMAIL = 5
export const QA_INVITATIONS_PENDING_TOTAL = 50
export const QA_INVITATION_DAYS = 7

export async function invitationEvent(c: C, actorId: string | null, action: "created" | "used" | "expired" | "revoked", detail: Record<string, unknown>) {
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: actorId ? "user" : "system", actor_id: actorId ?? "system", tenant_id: (detail.tenant_id as string) ?? null,
    capability: `onboarding.registration_invitation.${action}`, action_class: "write", status: "success", channel: "app.onboarding",
    input_redacted: detail as any, result_summary: null, duration_ms: 0,
  }).catch(() => undefined)
}

/**
 * Issues `count` email-bound invitations for one reserved QA identity. A transaction-scoped advisory lock serialises
 * all QA issuing, so the per-email and total limits are checked and enforced atomically (no race between counting
 * and inserting). Expired invitations for the email are marked expired (and audited) first.
 */
export async function issueQaInvitations(c: C, issuer: string, email: string, count: number) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const out = await pg.transaction(async (trx: any) => {
    await trx.raw(`select pg_advisory_xact_lock(hashtext('sedra:qa-registration-invitations'))`)
    const expired = await trx.raw(`update foulad_registration_invitation set status = 'expired', updated_at = now()
      where deleted_at is null and status = 'pending' and expires_at <= now() and email like 'qa-sedra-%@example.com' returning id, email`)
    const mine = await trx.raw(`select count(*)::int as n from foulad_registration_invitation where deleted_at is null and email = ? and status in ('pending','used')`, [email])
    const total = await trx.raw(`select count(*)::int as n from foulad_registration_invitation where deleted_at is null and status = 'pending' and email like 'qa-sedra-%@example.com'`)
    const n = mine.rows[0].n, t = total.rows[0].n
    if (n + count > QA_INVITATIONS_PER_EMAIL) throw new FouladError("conflict", `At most ${QA_INVITATIONS_PER_EMAIL} registration invitations per QA identity`, { reason: "qa_invitation_limit", existing: n })
    if (t + count > QA_INVITATIONS_PENDING_TOTAL) throw new FouladError("conflict", `At most ${QA_INVITATIONS_PENDING_TOTAL} unused QA invitations at a time; run the QA clean-up first`, { reason: "qa_invitation_total_limit", pending: t })
    const ids: string[] = []
    const expires = new Date(Date.now() + QA_INVITATION_DAYS * 864e5)
    for (let i = 0; i < count; i++) {
      const id = generateEntityId("", "rinv")
      await trx.raw(`insert into foulad_registration_invitation (id, code_hash, email, note, status, expires_at, created_by, created_at, updated_at) values (?, ?, ?, ?, 'pending', ?, ?, now(), now())`,
        [id, hashInviteCode(`SDR-R-${crypto.randomBytes(8).toString("hex").toUpperCase()}`), email, "QA acceptance (email-bound; issued by the QA reviewer)", expires, issuer])
      ids.push(id)
    }
    return { ids, total: n + count, expires_at: expires.toISOString(), expired: expired.rows as { id: string; email: string }[] }
  })
  if (out.expired.length) await invitationEvent(c, null, "expired", { invitation_ids: out.expired.map((r: any) => r.id), emails: [...new Set(out.expired.map((r: any) => r.email))] })
  await invitationEvent(c, issuer, "created", { invitation_ids: out.ids, email, count, expires_at: out.expires_at, kind: "qa" })
  return out
}

/** Single use, atomically: only one caller can turn a pending, unexpired invitation into used. */
export async function consumeInvitation(c: C, id: string, userId: string, detail: Record<string, unknown> = {}) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_registration_invitation set status = 'used', used_by = ?, used_at = now(), updated_at = now()
    where id = ? and deleted_at is null and status = 'pending' and expires_at > now() returning id, email`, [userId, id])
  const row = (r.rows ?? [])[0]
  if (row) await invitationEvent(c, userId, "used", { invitation_id: id, email: row.email, ...detail })
  return !!row
}

/**
 * Revokes the given invitations atomically: only rows that are still pending are changed (an invitation used,
 * expired or revoked in the meantime keeps its status), and only the rows actually revoked are audited.
 */
export async function revokeInvitations(c: C, actorId: string, ids: string[], detail: Record<string, unknown> = {}) {
  if (!ids.length) return [] as { id: string; email: string | null }[]
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_registration_invitation set status = 'revoked', updated_at = now()
    where id = any(?) and deleted_at is null and status = 'pending' returning id, email`, [ids])
  const rows: { id: string; email: string | null }[] = r.rows ?? []
  if (rows.length) await invitationEvent(c, actorId, "revoked", { invitation_ids: rows.map((x) => x.id), emails: [...new Set(rows.map((x) => x.email).filter(Boolean))], ...detail })
  return rows
}

/** One invitation found past its expiry (e.g. at code redeem): expired only if still pending, audited only then. */
export async function expireInvitation(c: C, id: string) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_registration_invitation set status = 'expired', updated_at = now()
    where id = ? and deleted_at is null and status = 'pending' and expires_at <= now() returning id, email`, [id])
  const row = (r.rows ?? [])[0]
  if (row) await invitationEvent(c, null, "expired", { invitation_ids: [row.id], email: row.email })
  return !!row
}

/** Daily (and on demand): pending invitations past their expiry become expired, with an audit entry. */
export async function expireRegistrationInvitations(c: C) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_registration_invitation set status = 'expired', updated_at = now()
    where deleted_at is null and status = 'pending' and expires_at <= now() returning id, email`)
  const rows = r.rows ?? []
  if (rows.length) await invitationEvent(c, null, "expired", { invitation_ids: rows.map((x: any) => x.id), emails: [...new Set(rows.map((x: any) => x.email).filter(Boolean))] })
  return { expired: rows.length }
}
