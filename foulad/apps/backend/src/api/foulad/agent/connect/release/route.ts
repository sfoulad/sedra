import { z } from "zod"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { releaseConnection } from "../../../../../lib/foulad/ai-authorization"
import { FouladError } from "../../../../../lib/foulad/errors"
import { sendError } from "../../../../../lib/foulad/http"
import { verifiedGatewayRelease } from "../../../../../lib/foulad/client-ip"

/**
 * POST /sedra/agent/connect/release { id } — the Sedra MCP gateway only (signed with MCP_GATEWAY_SHARED_SECRET,
 * see verifiedGatewayRelease). The gateway lost the OAuth grant holding this connection's credential (replayed code,
 * refresh token revoked by the client), so the connection is disconnected instead of staying active with a
 * credential nobody holds. 200 { id, status: "revoked" }; 401 without a valid signature; 404 unknown connection.
 */
const Body = z.object({ id: z.string().min(4).max(64) }).strict()
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const b = Body.safeParse(req.body ?? {})
    if (!b.success) throw new FouladError("invalid_input", "id is required")
    if (!verifiedGatewayRelease(req.headers as any, b.data.id)) throw new FouladError("unauthenticated", "Not signed by the Sedra MCP gateway")
    res.setHeader("Cache-Control", "no-store")
    res.json(await releaseConnection(req.scope, b.data.id))
  } catch (e) {
    sendError(res, e)
  }
}
