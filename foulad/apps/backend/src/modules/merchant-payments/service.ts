import { MedusaService } from "@medusajs/framework/utils"
import { MerchantPaymentAccount } from "./models/account"
import { MerchantPaymentEvent } from "./models/event"
import { PaymentAttachment, PaymentRecord } from "./models/payment-record"
import { Expense, ExpenseEvent } from "./models/expense"

class MerchantPaymentsModuleService extends MedusaService({ MerchantPaymentAccount, MerchantPaymentEvent, PaymentRecord, PaymentAttachment, Expense, ExpenseEvent }) {}

export default MerchantPaymentsModuleService
