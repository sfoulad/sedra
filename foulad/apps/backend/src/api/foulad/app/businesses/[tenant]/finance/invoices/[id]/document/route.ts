import { assertDownloadAllowed } from "../../../../../../../../../lib/foulad/act-as-downloads"
import { appRoute } from "../../../../../../_route"
import { hasRole } from "../../../../../../../../../lib/foulad/authz"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { invoiceDocument } from "../../../../../../../../../lib/foulad/erp/invoices"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"

/**
 * GET …/finance/invoices/{id}/document?language=en|ar — the ERP-issued PDF (managers and owners). Serves Core's stored copy;
 * the first request for a language asks the ledger to issue it once and stores it. 409 document_issued_elsewhere (with the
 * ledger's SHA-256) when the ledger issued it but Core holds no copy. Private, never cached, never a public URL.
 */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx, res) => {
  const actor = ctx!.actor
  const t = await tenantFor(req.scope, actor, req.params.tenant)
  if (!hasRole(actor, t.id, "manager")) throw new FouladError("tenant_forbidden", "Not authorized for this business")
  await assertDownloadAllowed(req.scope, actor, t, "invoice_pdf", req.params.id)
  const language = (req.query as any).language ?? "en"
  if (language !== "en" && language !== "ar") throw new FouladError("invalid_input", "language must be en or ar", { reason: "invalid_language" })
  const d = await invoiceDocument(req.scope, t.id, req.params.id, language, actor.id)
  res.setHeader("Cache-Control", "private, no-store")
  res.setHeader("Content-Type", "application/pdf")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("X-Document-SHA256", d.sha256)
  res.setHeader("Content-Disposition", `attachment; filename="${d.filename.replace(/[^\w.\- ]/g, "_")}"`)
  res.status(200).send(d.body)
})
