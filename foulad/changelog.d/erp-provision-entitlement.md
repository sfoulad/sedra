### Accounting (ERP)
- Every ledger start now tells ERP why the ledger is created: `entitlement { basis: paid_plan | opt_in | first_activity, reference }`, as sedra-erp's shared-database contract requires. Without one, nothing is sent and the request waits (`entitlement_missing`).
- ERP's 422 `entitlement_required` is recorded as a named permanent failure, and its 404 `not_provisioned` is read as "never started".
- An older ERP that refuses the new field gets the same start once more without it.
