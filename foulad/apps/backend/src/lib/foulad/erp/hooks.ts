/**
 * The only thing unrelated flows (plan change, profile, VAT and branch address saves) import from the ERP
 * code. Both entry points are best effort and silent: accounting is a background concern and must never fail, slow or change the
 * result of a merchant's own action. The ERP modules are loaded lazily inside the guard, so a broken or mocked ERP layer
 * cannot break the caller's import either.
 */
export async function afterMerchantDetailsChanged(c: any, tenantId: string, trigger: "profile_updated" | "plan_changed" = "profile_updated"): Promise<void> {
  try {
    await require("./setup").onMerchantDetailsChanged(c, tenantId, trigger)
  } catch {
    /* never fails the caller */
  }
}

// Business creation requests no ledger (lazy provisioning, owner decision 2026-12-06): a ledger is created only by the
// business's first financial fact, when its plan includes accounting.
