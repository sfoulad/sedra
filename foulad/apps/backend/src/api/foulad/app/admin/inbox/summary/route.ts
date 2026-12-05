import { appRoute } from "../../../_route"
import { handle } from "../../../notifications/summary/route"

/** Platform inbox: platform notifications (verification reviews, applications, platform alerts, QA monitoring) for
 * platform administrators, in the platform context only (audited); never in the merchant inbox. */
export const GET = appRoute({ superAdmin: true }, handle)
