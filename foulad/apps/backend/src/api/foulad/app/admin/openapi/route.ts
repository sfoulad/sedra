import { appRoute } from "../../_route"
import { buildAgentOpenApi } from "../../../../../lib/foulad/openapi-document"

/**
 * GET /sedra/app/admin/openapi — the complete Agent API specification (every enabled capability, including human-only,
 * platform-only and unpublished ones) for engineering. Platform administrators only, signed-in people only (API and AI
 * credentials are refused by the app API), audited as platform access, never cached. The unauthenticated /sedra/openapi
 * describes only the approved public operations.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => buildAgentOpenApi("internal", process.env.MEDUSA_BACKEND_URL || `${req.protocol}://${req.get("host")}`))
