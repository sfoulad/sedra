import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { devSecretMatches } from "../../../../../lib/foulad/app-auth"
import { CLIENT_IP_CANDIDATE_HEADERS, clientIpDetails } from "../../../../../lib/foulad/client-ip"
import { rateLimit } from "../../../../../lib/foulad/rate-limit"

/**
 * GET /sedra/app/diagnostics/client-ip — reserved test path. Shows how Core sees THIS request's client IP, to prove the
 * trust order (send a forged X-Real-IP or X-Forwarded-For and compare). Development only: the development secret
 * (FOULAD_DEV_AUTH_SECRET) is accepted only in local development and tests (qa-auth.ts), and the QA secret is not
 * accepted here, so on production this route never answers.
 *
 * Without the development secret (unset, not local, header missing or wrong) the route does not answer at
 * all: it passes the request on, so the framework's own 404 for an unknown route is returned, byte for byte the same
 * as for a path that does not exist. The secret goes in the `x-sedra-dev-secret` header, never in the URL. Rate-limited
 * after the secret check (a 429 would otherwise reveal the route). Returns only the caller's own request view;
 * nothing is stored or logged, nothing about other users.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
  if (!devSecretMatches(req.headers["x-sedra-dev-secret"])) return next()
  const d = clientIpDetails(req as any)
  const rl = rateLimit(`diag-client-ip:${d.ip}`, 10)
  if (!rl.allowed) return res.status(429).json({ error: { code: "rate_limited", message: "Too many requests" } })
  const h = req.headers as Record<string, string | string[] | undefined>
  const present: Record<string, string | null> = {}
  for (const name of CLIENT_IP_CANDIDATE_HEADERS) {
    const v = h[name]
    present[name] = v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v).slice(0, 500)
  }
  res.setHeader("Cache-Control", "no-store")
  res.json({
    ip: d.ip,
    source: d.source,
    trusted_header: d.trusted_header,
    gateway_signature_configured: (process.env.MCP_GATEWAY_SHARED_SECRET ?? "").length >= 32,
    socket_address: (req as any).socket?.remoteAddress ?? null,
    candidate_headers: present,
  })
}
