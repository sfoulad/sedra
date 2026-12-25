/** Reason codes for withdrawing consent or blocking a customer (audited; never shown to the customer). Own module so capability definitions load without the customer queries. */
export const CUSTOMER_CHANGE_REASONS = ["customer_request", "abuse", "fraud_risk", "chargeback_risk", "staff_error", "other"] as const
