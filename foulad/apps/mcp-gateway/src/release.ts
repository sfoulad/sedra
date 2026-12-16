import { signedReleaseHeaders } from "./security"
import type { Env } from "./index"

const RELEASE_TIMEOUT_MS = 5000

/**
 * Asks Core to release connection `id` (5 s timeout). Never throws; the outcome is logged with a random reference
 * and the connection id (never a credential or signature), so a failed release can be found and finished by hand.
 * "released" (200), "gone" (404: Core has no such gateway connection; nothing to retry), or "failed" (anything else,
 * no secret, timeout: worth retrying).
 */
export async function releaseOutcome(env: Env, id: string): Promise<"released" | "gone" | "failed"> {
  const headers = await signedReleaseHeaders(id, env.MCP_GATEWAY_SHARED_SECRET)
  if (!headers) return "failed"
  const ref = crypto.randomUUID()
  try {
    const r = await fetch(`${env.FOULAD_API_URL.replace(/\/$/, "")}/sedra/agent/connect/release`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "sedra-mcp-gateway/0.5", ...headers },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
    })
    await r.body?.cancel().catch(() => undefined)
    console.log(JSON.stringify({ event: r.ok ? "mcp_grant_revoked_released" : r.status === 404 ? "mcp_grant_release_not_found" : "mcp_grant_release_failed", ref, connection_id: id, status: r.status }))
    return r.ok ? "released" : r.status === 404 ? "gone" : "failed"
  } catch (e: any) {
    console.log(JSON.stringify({ event: "mcp_grant_release_failed", ref, connection_id: id, error: e?.name === "TimeoutError" ? "timeout" : String(e?.name ?? "error") }))
    return "failed"
  }
}
/** True only when Core released the connection. */
export async function releaseConnection(env: Env, id: string) {
  return (await releaseOutcome(env, id)) === "released"
}
