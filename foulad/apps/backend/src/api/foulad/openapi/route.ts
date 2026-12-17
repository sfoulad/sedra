import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { buildAgentOpenApi } from "../../../lib/foulad/openapi-document"

/**
 * GET /sedra/openapi (and the legacy /foulad/openapi) — OpenAPI 3.1 for the released Agent API. Unauthenticated, so it
 * describes only the approved public operations (lib/foulad/public-agent-operations.ts). The complete specification is
 * GET /sedra/app/admin/openapi for platform administrators. What is described never changes who may call it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  res.setHeader("Access-Control-Allow-Origin", "*")
  res.setHeader("Cache-Control", "public, max-age=300")
  res.json(buildAgentOpenApi("public", process.env.MEDUSA_BACKEND_URL || `${req.protocol}://${req.get("host")}`))
}
