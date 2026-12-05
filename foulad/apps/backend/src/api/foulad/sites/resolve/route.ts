import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { sendError } from "../../../../lib/foulad/http"
import { FouladError } from "../../../../lib/foulad/errors"
import { rateLimit } from "../../../../lib/foulad/rate-limit"
import { TenantScope } from "../../../../lib/foulad/scope"
import { WEBSITE_MODULE } from "../../../../modules/website"
import { TENANT_MODULE } from "../../../../modules/tenant"
import { isTestBusiness } from "../../../../lib/foulad/test-business"
import { publicSite } from "../../../../lib/foulad/website"
import { qaLinkBusiness } from "../../../../lib/foulad/qa-context"
import { SERVING_FILTER, isPlatformHost, isServable } from "../../../../lib/foulad/custom-domain-policy"
import { ROOT_HOST, addressUrl, resolveAddress, websiteUrl } from "../../../../lib/foulad/website-address"

/**
 * GET /sedra/sites/resolve?host=<hostname> — which business a verified website hostname belongs to, for the
 * Sedra sites worker. Returns only public data (handle and the storefront's publishable key, which is public
 * by design). A custom domain resolves only while its status is active; pending, unverified, failed, removed or unknown
 * hostnames return 404. Additive fields: domain_kind and domain_status (the Worker re-checks them).
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    if (!rateLimit(`sites-resolve:${req.ip ?? "?"}`, 600).allowed) throw new FouladError("rate_limited", "Too many requests")
    const q = req.query as any
    let tenantId: string | null = null
    let address: { address: string; redirect_to: string | null } | null = null
    let domain: { kind: string; status: string } | null = null
    if (q.address !== undefined) {
      // sedra.one/<address>: the free default website address.
      const r = await resolveAddress(req.scope, String(q.address))
      if (!r) throw new FouladError("not_found", "Unknown address")
      tenantId = r.tenantId
      address = { address: r.address, redirect_to: r.redirect_to }
    } else {
      const host = String(q.host ?? "").trim().toLowerCase().replace(/\.$/, "")
      if (!/^[a-z0-9.-]{4,253}$/.test(host)) throw new FouladError("invalid_input", "host or address is required")
      // A custom domain is served only when active (Cloudflare confirmed the hostname and the certificate). Platform hosts are never resolved here.
      const [d] = await (req.scope as any).resolve(WEBSITE_MODULE).listDomains({ hostname: host, ...SERVING_FILTER }, { take: 1 })
      if (!d || !isServable(d) || (d.kind === "custom" && isPlatformHost(host))) throw new FouladError("not_found", "Unknown hostname")
      tenantId = d.tenant_id
      domain = { kind: d.kind, status: d.status }
    }
    const t = await (req.scope as any).resolve(TENANT_MODULE).retrieveTenant(tenantId!)
    // Internal test businesses are never served to the public; a valid draft preview token (a private,
    // authorized view issued by the team) or a signed QA storefront link (qa-link.ts, issued only to platform admins and
    // QA identities, naming exactly this business and checked against its test_business flag) may open them. A real
    // business is never opened by either: the QA link is honoured only when this business is the flagged test business
    // the link names.
    let privatePreview = false
    if (isTestBusiness(t) && q.preview) {
      await publicSite(req.scope, t.id, String(q.preview)).catch(() => { throw new FouladError("not_found", "Unknown hostname") })
      privatePreview = true
    }
    if (isTestBusiness(t) && !privatePreview && q.qa) {
      const qaT = await qaLinkBusiness(req.scope, String(q.qa))
      if (!qaT || qaT.id !== t.id) throw new FouladError("not_found", "Unknown hostname")
      privatePreview = true
    }
    if (t.status !== "active" || (isTestBusiness(t) && !privatePreview)) throw new FouladError("not_found", "Unknown hostname")
    const keyIds = await TenantScope.publishableKeyIds(req.scope, t.id)
    const keys = keyIds.length ? await (req.scope as any).resolve(Modules.API_KEY).listApiKeys({ id: keyIds, type: "publishable", revoked_at: null }, { take: 1 }) : []
    if (!keys.length) throw new FouladError("not_found", "Unknown hostname")
    const [primary] = await (req.scope as any).resolve(WEBSITE_MODULE).listDomains({ tenant_id: t.id, is_primary: true, status: { $ne: "removed" } }, { take: 1 })
    res.setHeader("Cache-Control", privatePreview ? "private, no-store" : "public, max-age=60")
    if (privatePreview) res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive")
    res.json({
      host: address ? ROOT_HOST : String(q.host).trim().toLowerCase().replace(/\.$/, ""), business: t.handle, publishable_key: keys[0].token, primary_host: primary?.hostname ?? null,
      // Additive: address routing (base path) and the canonical public URL.
      domain_kind: domain?.kind ?? null, domain_status: domain?.status ?? null, address: address?.address ?? null, redirect_to: address?.redirect_to ? addressUrl(address.redirect_to) : null, website_url: await websiteUrl(req.scope, t.id),
    })
  } catch (e) {
    sendError(res, e)
  }
}
