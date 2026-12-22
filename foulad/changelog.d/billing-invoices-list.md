billing: paged invoice history for the Sedra subscription

- Core: new read-only `GET /sedra/app/businesses/{tenant}/billing/invoices` (alias `/foulad/app/...`) lists this business's Sedra subscription invoices, newest first, paged with `limit` (1-100, default 50) and an opaque `cursor`, optional `status` (open, paid, void). Owners and managers only, tenant scoped, drafts never listed. Returns `invoices`, `count`, `limit` and `next_cursor`; each invoice is the same view as `GET billing` returns (exact decimal strings, no gateway credentials), so the 12-invoice cap of the overview no longer hides older history.
- Additive: `GET billing` is unchanged. MCP coverage row `GET billing/invoices` maps to `billing.get`. No write path, no provider call, `SUBSCRIPTION_CHARGING_LIVE` untouched.
