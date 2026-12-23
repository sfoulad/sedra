import { FouladError } from "./errors"
import { audit } from "./admin-audit"
import { hasPermission } from "./permissions"
import { isActingIn } from "./act-as-audit"
import type { Actor } from "./authz"

/**
 * Download gate for the direct routes that serve a financial document or export (invoice and quotation PDFs, expense
 * receipts, payment receipts and attachments). Call it BEFORE anything is read, issued or stored: the PDF routes ask the
 * ledger to issue a document on first download, which an acting administrator must never trigger. Keeps each route's own
 * role gate (call it in addition). While acting the permission `finance.documents.download` is never held
 * (ACT_AS_DENIED_PERMISSIONS): the attempt is audited (route kind and resource id only, no content) and refused with
 * 403 forbidden, details.reason act_as_financial_download. Everyone else keeps today's access (manager by default).
 * The registry guard test (act-as-downloads.unit.spec.ts) fails for any download route that does not call this.
 */
export async function assertDownloadAllowed(c: any, actor: Actor, tenant: { id: string; settings?: any }, kind: string, resourceId?: string | null) {
  if (hasPermission(actor, tenant, "finance.documents.download")) return
  if (isActingIn(actor, tenant.id)) {
    await audit(c, actor, tenant.id, "act_as.download_denied", "sensitive", { kind, resource_id: resourceId ?? null }, { reason: "act_as_financial_download" })
    throw new FouladError("forbidden", "Administrators acting as a business cannot download financial documents", { reason: "act_as_financial_download" })
  }
  throw new FouladError("forbidden", 'You do not have the "finance.documents.download" permission in this business', { reason: "missing_permission", permission: "finance.documents.download" })
}
