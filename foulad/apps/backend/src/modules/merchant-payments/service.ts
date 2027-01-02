import { MedusaService } from "@medusajs/framework/utils"
import { MerchantPaymentAccount } from "./models/account"
import { MerchantPaymentEvent } from "./models/event"
import { PaymentAttachment, PaymentRecord } from "./models/payment-record"
import { Expense, ExpenseEvent } from "./models/expense"
import { PaymentCaptureAttempt } from "./models/capture-attempt"

class MerchantPaymentsModuleService extends MedusaService({ MerchantPaymentAccount, MerchantPaymentEvent, PaymentRecord, PaymentAttachment, Expense, ExpenseEvent, PaymentCaptureAttempt }) {}

export default MerchantPaymentsModuleService
