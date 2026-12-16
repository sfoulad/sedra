import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** DELETE …/calendar/events/:id — removes one of the business's own events (managers). */
export const DELETE = appRoute({ limit: 30 }, async (req, b, ctx) => invokeForApp(req, ctx!, "calendar.events.delete", { id: req.params.id }, b))
