import { appRoute } from "../../_route"
import { helpdeskCatalog } from "../../../../../lib/foulad/helpdesk"

/** GET /sedra/app/helpdesk/catalog — Helpdesk categories, priorities and statuses with en/ar labels (static). */
export const GET = appRoute({}, async () => helpdeskCatalog())
