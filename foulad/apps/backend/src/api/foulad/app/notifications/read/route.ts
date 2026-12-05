import { inboxWriteScope } from "../../../../../lib/foulad/notification-scope"
import { appRoute } from "../../_route"
import { MarkBody, markNotifications } from "../../../../../lib/foulad/notification-inbox"

/**
 * POST /sedra/app/notifications/read { ids?: string[], all?: true, tenant_id?, specialist?, before? } — mark my
 * notifications as read. ids and filters combine (intersection); only the caller's own notifications ever match.
 */
/** Shared with the platform inbox (/sedra/app/admin/inbox), which runs it in the platform context. */
export const handle = async (req: any, b: any, ctx: any) => ({ marked_read: await markNotifications(req.scope as any, ctx!.actor.id, b, true, inboxWriteScope(ctx!.actor, b)) })

export const POST = appRoute({ limit: 60, body: MarkBody }, handle)
