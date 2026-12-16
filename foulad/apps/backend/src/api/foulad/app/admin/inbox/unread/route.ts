import { appRoute } from "../../../_route"
import { handle } from "../../../notifications/unread/route"
import { MarkBody } from "../../../../../../lib/foulad/notification-inbox"

/** Platform inbox: platform notifications (verification reviews, applications, platform alerts, QA monitoring) for
 * platform administrators, in the platform context only (audited); never in the merchant inbox. */
export const POST = appRoute({ superAdmin: true, limit: 60, body: MarkBody }, handle)
