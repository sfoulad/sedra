import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { sendError } from "../../../../../lib/foulad/http"
import { TenantScope } from "../../../../../lib/foulad/scope"
import { storeTenant } from "../../_tenant"
import { assertQaCustomerAllowed } from "../../../../../lib/foulad/qa-customer"

/** POST /store/foulad/customers/link — records that the logged-in customer shops at this business. Idempotent. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const { tenant } = await storeTenant(req)
    const customerId = req.auth_context.actor_id
    // Identity containment: a test-number-only (QA) customer is never linked to a real business.
    await assertQaCustomerAllowed(req.scope, customerId, null, tenant.id)
    if (!(await TenantScope.hasCustomer(req.scope, tenant.id, customerId))) {
      await (req.scope as any).resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant.id }, [Modules.CUSTOMER]: { customer_id: customerId } })
    }
    res.json({ linked: true, tenant: tenant.handle })
  } catch (e) {
    sendError(res, e)
  }
}
