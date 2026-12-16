import { MedusaService } from "@medusajs/framework/utils"
import { BillingAccount } from "./models/account"
import { BillingInvoice } from "./models/invoice"
import { BillingLedgerEntry } from "./models/ledger"
import { BillingRefund } from "./models/refund"
import { BillingSubscriptionEvent } from "./models/subscription-event"

class BillingModuleService extends MedusaService({ BillingAccount, BillingInvoice, BillingLedgerEntry, BillingSubscriptionEvent, BillingRefund }) {}

export default BillingModuleService
