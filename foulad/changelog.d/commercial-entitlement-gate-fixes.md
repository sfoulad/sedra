Commercial engine A1, corrective (Guardian items 1 and 5):

- External AI and API clients on capabilities without a business (for example `platform.whoami`, `tenants.list`, `reports.compare_businesses`) are refused with `403 not_in_plan` (`feature: ai_integrations`) unless at least one of the credential's businesses includes `features.ai_integrations`. `reports.compare_businesses` also skips every business whose plan excludes it.
- ERP ledger provisioning reads the plan fresh instead of through the 15 s gate cache, so a stale allow can no longer create a ledger after a downgrade. An existing ledger is still never cut off.
