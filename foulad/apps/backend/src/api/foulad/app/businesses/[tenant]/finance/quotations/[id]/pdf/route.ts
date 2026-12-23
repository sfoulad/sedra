import { assertDownloadAllowed } from "../../../../../../../../../lib/foulad/act-as-downloads"
import { appRoute } from "../../../../../../_route"
import { hasRole } from "../../../../../../../../../lib/foulad/authz"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"
import { quotationPdf } from "../../../../../../../../../lib/foulad/erp/quotations"

/**
 * GET …/finance/quotations/{id}/pdf?language=en|ar — the merchant-branded PDF of a SENT quotation (managers and owners). ERP issues each
 * document once per language; the first download stores the copy in the business's private document store and every later one serves
 * it. Private, never cached. 409 quotation_not_sent, erp_not_active, erp_capability_missing or erp_document_unavailable.
 */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx, res) => {
  const actor = ctx!.actor
  const t = await tenantFor(req.scope, actor, req.params.tenant)
  if (!hasRole(actor, t.id, "manager")) throw new FouladError("tenant_forbidden", "Not authorized for this business")
  await assertDownloadAllowed(req.scope, actor, t, "quotation_pdf", req.params.id)
  const language = (req.query as any).language === "ar" ? "ar" : "en"
  const r: any = await quotationPdf({ container: req.scope, tenantId: t.id, actor: { type: actor.type, id: actor.id }, requestId: null }, req.params.id, language, `${actor.type}:${actor.id}`)
  if (!r.available) throw new FouladError("conflict", "Quotations are not available for this business", { reason: r.reason, status: r.status })
  res.setHeader("Cache-Control", "private, no-store")
  res.setHeader("Content-Type", r.pdf.content_type)
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Content-Disposition", `attachment; filename="${r.pdf.filename}"`)
  res.status(200).send(r.pdf.body)
})
