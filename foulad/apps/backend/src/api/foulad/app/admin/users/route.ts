import { Modules } from "@medusajs/framework/utils"
import { appRoute } from "../../_route"
import { limitOf, nextOffsetCursor, offsetFrom, sortOf } from "../../../../../lib/foulad/paging"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { APP_ACCESS_MODULE } from "../../../../../modules/app-access"
import { isTestEmail } from "../../../../../lib/foulad/test-accounts"

/**
 * GET /sedra/app/admin/users?q=&limit=&cursor=&sort=email|created_at (prefix - for descending)
 * People with Sedra accounts: sign-in identities, memberships and platform-admin status.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const limit = limitOf(q), offset = offsetFrom(q)
  const s = req.scope as any
  const filters: any = q.q ? { q: String(q.q).slice(0, 80) } : {}
  const [users, count] = await s.resolve(Modules.USER).listAndCountUsers(filters, { take: limit, skip: offset, order: sortOf(q, ["email", "created_at"], "-created_at") })
  const ids = users.map((u: any) => u.id)
  const [identities, members, admins] = ids.length ? await Promise.all([
    s.resolve(APP_ACCESS_MODULE).listAppIdentities({ user_id: ids }, { take: 1000 }),
    s.resolve(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: ids }, { take: 5000 }),
    s.resolve(TENANT_MODULE).listPlatformAdmins({ user_id: ids }, { take: 1000 }),
  ]) : [[], [], []]
  return {
    users: users.map((u: any) => {
      const ids_ = identities.filter((i: any) => i.user_id === u.id)
      return {
        id: u.id, email: /@users\.(sedra|foulad-os)\.invalid$/.test(u.email) ? null : u.email,
        name: [u.first_name, u.last_name].filter(Boolean).join(" ") || ids_.find((i: any) => i.display_name)?.display_name || null,
        platform_admin: admins.some((a: any) => a.user_id === u.id),
        // QA identities (reserved test emails) are labelled so the apps never count them as people.
        is_test_account: isTestEmail(u.email),
        sign_in: ids_.map((i: any) => ({ provider: i.provider, email: i.email, last_login_at: i.last_login_at })),
        memberships: members.filter((m: any) => m.actor_id === u.id).length,
        created_at: u.created_at,
      }
    }),
    count,
    next_cursor: nextOffsetCursor(offset, users.length, count),
  }
})
