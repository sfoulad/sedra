import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"

type C = any
/**
 * A customer who asked for erasure (the relationship is "erased" or the customer record carries sedra_erased_at) is never written to: not a
 * block or unblock, not notes, not channels, not consent, not classification or contact, and no relationship row is created for them.
 * Called before any write and in dry-run previews; also when the customer has no relationship row at this business.
 */
export async function assertRecordWritable(c: C, tenantId: string, customerId: string, rel?: any) {
  const row = rel !== undefined ? rel : (await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 }))[0]
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  if (row?.status === "erased" || cu?.metadata?.sedra_erased_at) throw new FouladError("conflict", "This customer asked for their data to be erased; the record cannot be changed", { reason: "customer_erased" })
}

