accounting: state the entitlement when asking the ERP for a ledger

- Core: `POST /v1/provision` now carries `entitlement: {basis, reference}` (`paid_plan` for a live merchant whose plan includes `features.erp_accounting`, `opt_in` for a test business that opted in). The shared-database ERP provisions lazily and answers 422 `entitlement_required` without it. Eligibility, timing and the rest of the provisioning flow are unchanged; nothing is sent for a business that is not eligible. Additive.
