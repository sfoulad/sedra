import { z } from "zod"
import { appRoute } from "../../../_route"
import { recoveryReport } from "../../../../../../lib/foulad/erp/recovery"

/**
 * GET /sedra/app/admin/accounting/recovery-report?tenant_id=ten_... — read-only classification of every failed or waiting accounting
 * event, platform-wide or for one business (platform admins). Counts, causes, owners, exact amounts per currency, synthetic QA versus real
 * (same rule as the production reports). SELECTs only: nothing is written and the ledger is not contacted. Contract: docs/contracts/erp-gateway.md.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = z.object({ tenant_id: z.string().regex(/^ten_[A-Za-z0-9]+$/).optional() }).parse(req.query)
  return recoveryReport(req.scope, { tenantId: q.tenant_id })
})
