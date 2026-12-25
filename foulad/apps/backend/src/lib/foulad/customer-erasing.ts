import { Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

type C = any

/** Whether an erasure of this customer has started or finished (customers.eraseCustomer writes these markers). */
export async function customerBeingErased(c: C, customerId: string) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  return !!(cu?.metadata?.sedra_erase_claimed_at || cu?.metadata?.sedra_erased_at)
}
export const erasingRefusal = () => new FouladError("conflict", "This account is being deleted, so a sign-in method cannot be added to it", { reason: "account_deletion_in_progress" }, {
  en: "This account is being deleted, so a sign-in method cannot be added to it.", ar: "يجري حذف هذا الحساب، لذلك لا يمكن إضافة طريقة دخول إليه.",
})
