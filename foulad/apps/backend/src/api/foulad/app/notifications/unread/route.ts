import { inboxWriteScope } from "../../../../../lib/foulad/notification-scope"
import { appRoute } from "../../_route"
import { MarkBody, markNotifications } from "../../../../../lib/foulad/notification-inbox"

/**
 * POST /sedra/app/notifications/unread { ids?: string[], all?: true, tenant_id?, specialist?, before? } — mark my
 * notifications as unread again. Same body and scoping as /read.
 */
/** Shared with the platform inbox (/sedra/app/admin/inbox), which runs it in the platform context. */
export const handle = async (req: any, b: any, ctx: any) => ({ marked_unread: await markNotifications(req.scope as any, ctx!.actor.id, b, false, inboxWriteScope(ctx!.actor, b)) })

export const POST = appRoute({ limit: 60, body: MarkBody }, handle)
