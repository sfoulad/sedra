import { inboxWriteScope } from "../../../../../lib/foulad/notification-scope"
import { appRoute } from "../../_route"
import { ArchiveBody, archiveNotifications } from "../../../../../lib/foulad/notification-inbox"

/**
 * POST /sedra/app/notifications/archive { ids?, all?, tenant_id?, specialist?, before?, include_action_required? } —
 * archive my own inbox items (they leave the list, unread count and summary). Unresolved action-required items are
 * skipped unless include_action_required is true. Only the caller's own notifications ever match.
 */
/** Shared with the platform inbox (/sedra/app/admin/inbox), which runs it in the platform context. */
export const handle = async (req: any, b: any, ctx: any) => ({ archived: await archiveNotifications(req.scope as any, ctx!.actor.id, b, inboxWriteScope(ctx!.actor, b)) })

export const POST = appRoute({ limit: 60, body: ArchiveBody }, handle)
