accounting: lazy ledger provisioning; real merchant activation off by default

- A ledger is created only by a business's first financial fact. Registration, business creation, plan changes, profile saves and the background sweep no longer request one.
- New server gate `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` (default off): no new ledger of a real merchant is requested or started until the owner approves activation. `SEDRA_DISABLE_ERP_AUTO_PROVISION` still wins. Existing ledgers and test businesses are not affected. No API change.
