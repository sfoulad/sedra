import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { TenantScope } from "./scope"
import { isTestBusiness } from "./test-business"
import { isTestEmail } from "./test-accounts"
import { isProductionRuntime } from "./runtime-env"
import { TENANT_MODULE } from "../../modules/tenant"
import { BOOKING_MODULE } from "../../modules/booking"
import { QA_CUSTOMER_FLAG } from "./qa-auth"

/**
 * QA shoppers buy and book only at test businesses. A customer is a QA shopper when flagged at a QA sign-in
 * (customer-auth.ts), or, on production, when the customer's or the given (guest) email is a reserved test address.
 * Shared by checkout (carts and payment sessions) and bookings (hold, payment, confirm). Test businesses are never
 * affected, and neither are real customers.
 */
export async function assertQaCustomerAllowed(c: any, customerId: string | null | undefined, email: string | null | undefined, tenantId: string | null | undefined) {
  const customer = customerId ? await c.resolve(Modules.CUSTOMER).retrieveCustomer(customerId).catch(() => null) : null
  const flagged = customer?.metadata?.[QA_CUSTOMER_FLAG] === true
  const testAddress = isProductionRuntime() && (isTestEmail(email) || isTestEmail(customer?.email))
  if (!flagged && !testAddress) return
  const [tenant] = tenantId ? await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 }) : []
  if (tenant && isTestBusiness(tenant)) return
  throw new FouladError("forbidden", "Test accounts can only buy or book at test businesses", { reason: "qa_identity_test_businesses_only" })
}

/** Cart checkout (completion and payment sessions). */
export async function assertQaCheckoutAllowed(c: any, cartId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "email", "customer_id", "sales_channel_id"], filters: { id: cartId } })
  if (!cart) return
  const tenantId = await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)
  await assertQaCustomerAllowed(c, cart.customer_id, cart.email, tenantId)
}

/** A payment collection opened for a booking deposit (no cart): the booking's customer and business decide. */
export async function assertQaBookingPaymentAllowed(c: any, paymentCollectionId: string) {
  const [b] = await c.resolve(BOOKING_MODULE).listBookings({ payment_collection_id: paymentCollectionId }, { take: 1 })
  if (b) await assertQaCustomerAllowed(c, b.customer_id, b.guest?.email ?? null, b.tenant_id)
}
