import { OAuthError } from "@cloudflare/workers-oauth-provider"
import { markExchanged } from "./claim"
import { signedClientIpHeaders } from "./security"
import type { Env } from "./index"
import type { AuthProps } from "./session-binding"

/**
 * Code exchange of a consent approval: Sedra Core created the connection as pending (it cannot authenticate), and it
 * becomes active only now, when the assistant exchanges the code. An approval whose code is never exchanged (the
 * browser stopped, the assistant failed) stays pending and Core expires it. The authorization is also marked
 * exchanged, so a repeated Allow never hands out the used code again. Refused (4xx): invalid_grant, which revokes
 * this grant too. Core unreachable: temporarily_unavailable, and the code stays usable for a retry.
 */
export async function activateOnExchange(env: Env, props: AuthProps | undefined) {
  if (props?.activation !== "pending") return undefined
  // The token endpoint caller's IP, signed like every other gateway call to Core (core() in authorize.ts), so Core
  // rate-limits per caller and per credential, never all activations in one Cloudflare egress-IP bucket.
  const ipHeaders = await signedClientIpHeaders(env.REQUEST_CLIENT_IP ?? null, env.MCP_GATEWAY_SHARED_SECRET)
  const r = await fetch(`${env.FOULAD_API_URL.replace(/\/$/, "")}/sedra/agent/connect/activate`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${props.apiToken}`, "user-agent": "sedra-mcp-gateway/0.5", ...ipHeaders },
    body: "{}",
  }).catch(() => null)
  if (r) await r.body?.cancel().catch(() => undefined)
  if (!r || r.status >= 500 || r.status === 429) throw new OAuthError("temporarily_unavailable", { description: "Sedra is temporarily unavailable; try again", statusCode: 503 })
  if (!r.ok) throw new OAuthError("invalid_grant", { description: "This Sedra connection is no longer waiting to be connected. Connect again." })
  if (props.authz) await markExchanged(env.AUTHZ_CLAIM, props.authz).catch(() => undefined)
  const { activation: _a, authz: _s, ...rest } = props
  return { newProps: rest }
}
