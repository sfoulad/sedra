import { appRoute } from "../../../_route"
import { handle } from "../../../notifications/archive/route"
import { ArchiveBody } from "../../../../../../lib/foulad/notification-inbox"

/** Platform inbox: platform notifications (verification reviews, applications, platform alerts, QA monitoring) for
 * platform administrators, in the platform context only (audited); never in the merchant inbox. */
export const POST = appRoute({ superAdmin: true, limit: 60, body: ArchiveBody }, handle)
