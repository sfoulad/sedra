app: business activity timeline (Beta)

- New `GET /sedra/app/businesses/{tenant}/activity` and `GET /sedra/app/activity?tenant_id=` (same response), capability `operations.activity` (managers and owners; MCP tool `operations_activity`). Contract: `docs/contracts/business-activity.md`.
- What happened in the business, worded for its owner (en/ar): orders, payments, bookings, stock, catalogue, prices, promotions, website, delivery and finance changes, and declined requests, each with its actor (person, specialist, assistant or Sedra). Reads, previews, dry runs, failures and sign-ins are never listed. Bursts of the same change by the same actor within 10 minutes fold into one event with `count`.
- Additive. The full audit record stays at `operations.audit_log`.
