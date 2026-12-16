# Commercial catalogue API (contract v1)

Status: stable, 2026-12-05. Consumers: sedra.one and Sedra Marketing, the Sedra app (Apple). Core is the only source of
packages, prices, included capabilities and limits; clients never hardcode them. Owner brief 2026-12-05, section 11.

## Endpoint

`GET /sedra/catalog/packages?currency=bhd`

- Public and read-only: no sign-in, no credentials, no cookies. Rate limit 120 requests per minute per IP
  (`429 rate_limited`, `Retry-After`).
- `Cache-Control: public, max-age=300`; `Access-Control-Allow-Origin: *`. Clients may cache for 5 minutes.
- `currency`: three letters, default `bhd`. A currency without configured prices lists the packages with `prices: null`;
  prices are never converted or invented. Launch prices exist in BHD only.
- Errors use the Sedra error envelope: `400 invalid_input` (`details.field: currency`), `429 rate_limited`.

## Response

```json
{
  "catalogue_version": 1,
  "currency_code": "bhd",
  "billing_live": false,
  "billing_cycles": ["monthly", "yearly"],
  "packages": [
    {
      "code": "pro",
      "plan_version": 1,
      "name": { "en": "Pro", "ar": "المحترف" },
      "description": null,
      "tagline": { "en": "For growing businesses.", "ar": "للأعمال النامية." },
      "sort": 20,
      "highlighted": true,
      "self_service": true,
      "available_for_new": true,
      "contact_sales": false,
      "contact": null,
      "currency_code": "bhd",
      "prices": { "monthly": "9.900", "yearly": "99.000" },
      "free": false,
      "trial": { "available": true, "days": 14 },
      "grace_days": 7,
      "limits": { "media_storage_mb": 2048, "staff": 6, "locations": 2, "products": 1000, "monthly_orders": 1000, "monthly_reservations": 1000, "stores": 1 },
      "capabilities": [{ "key": "features.custom_domains", "kind": "feature", "name": { "en": "...", "ar": "..." }, "category": "website", "availability": "available", "included": true }],
      "modules": ["commerce.physical", "reservations"],
      "terms": {
        "marketplace_commission_percent": "3",
        "marketplace_commission_applies_to": "sedra_marketplace_sales_only",
        "support": "priority",
        "cloud_intelligence": "professional",
        "ai_automation": "standard",
        "invoices": "full",
        "ai_specialists": 6
      }
    }
  ],
  "capability_definitions": [{ "key": "limits.products", "kind": "limit", "name": { "en": "Products", "ar": "المنتجات" }, "description": "...", "category": "catalog", "availability": "available" }]
}
```

Rules for clients:

- Show `packages` in the order returned (`sort`). Show the `highlighted` package as the recommended one.
- Money is a decimal string in the currency's precision (BHD: 3 decimals). Never do arithmetic in floating point.
- `limits`: `null` means unlimited. Keys can be added; show unknown keys using `capability_definitions`.
- `capabilities`: every catalogue key with `included`. `availability: planned` means "coming soon"; do not sell it
  as available. `label` (additive, 2026-12-05) is the one answer for the badge, on every capability and every
  `capability_definitions` entry: `available`, `beta` or `coming`. `coming`: `availability: planned`. `beta`:
  `availability: preview`, or a key Sedra records but does not enforce yet (`enforcement: recorded` or `planned`, for
  example `features.remove_branding`). `available`: built and enforced (for example `features.website_publishing`).
  `beta: true` is the boolean form of `label: "beta"`; show a Beta label for it. A built and enforced key can be labelled beta by an explicit `beta: true` on its definition (`features.invoices_full`, `banking`, `vat_reports`, `quotations`, `purchasing`, 2026-12-05: `availability: available`, `label: beta`, `included` true for plans that leave them unset). Existing fields are unchanged.
- Response fields present in the implementation that the example above does not show (all additive within `catalogue_version: 1`):
  `capability_definitions[].unit` (present only on limit definitions that have a unit, for example storage in megabytes);
  `packages[].provider_prices` (present only when an enabled billing provider publishes its own prices; shape in
  [subscriptions.md](subscriptions.md), "Provider-specific pricing"); `packages[].capabilities[].label` and `.beta` as
  described above.
- `self_service: false` (Enterprise): no price and no trial; show `contact` when present, otherwise the general
  contact route.
- `trial.available`: a trial can be offered for this package. Eligibility for a specific business (one trial per
  business and owner) is decided by Core when the trial is requested, not by this catalogue.
- `billing_live: false`: subscriptions are not charged yet. Prices are the published offer.
- `marketplace_commission_percent` applies only to sales through Sedra Marketplace, never to the merchant's own
  website. A business's rate is the one in force when each transaction is made.
- Fields are only added, never removed or renamed, within `catalogue_version: 1`.

## Never published

Internal cost allowances (`offer.internal`, for example the monthly cloud AI ceiling), custom allowances for a
business, businesses and merchant data, development, sandbox and internal-test plans, hidden packages
(`public: false`) and retired versions. Only the newest active version of each package is listed; businesses already
on an older version keep it (pinned versions).

## Configuration (Platform Admin)

- Packages are plan versions with `classification: commercial` and an `offer`.
- `POST /sedra/app/admin/plans` with `offer` creates a new version. Prices, trial, grace, terms and internal settings
  change only this way. A new version created without an `offer` copies the previous one as hidden (`public: false`), so
  it is published only when an administrator sets `public: true`.
- `PATCH /sedra/app/admin/plans/{code}/offer { changes, reason }` changes the presentation of the newest active
  version in place. The keys it accepts are `public`, `available_for_new`, `sort`, `display_name`, `description`,
  `tagline`, `highlighted` and `contact`. Only the keys sent change; every other key keeps its value. Any other key
  returns `400` with `details.reason: new_version_required`. Each change is audited as `admin.plans.offer`, with the
  values before and after. `contact.url` must be `https://`.
- The launch configuration (Start, Pro, Growth, Enterprise) is created once at deploy if no package with that code
  exists (`seed-commercial-packages`). It never changes:
  - a configured package;
  - the default plan;
  - the registration Free plan;
  - any business.

## Related

The subscription and usage APIs for a signed-in business are delivered separately. Entitlement keys are defined in
`docs/commercial-catalog.md`.

## HQ additions (platform admins, additive, 2026-12-10)

- `POST /sedra/app/admin/plans/{code}/migrate` accepts `dry_run: true`: the same body and response (`moved`, `businesses[]` with
  `from_version`, `skipped[]`) as a preview. Nothing is changed, no audit row, no ledger notification.
- `GET /sedra/app/admin/payments/queue`: platform-wide queue of verified LIVE merchant payment accounts awaiting approval
  (`accounts[]`: `id`, `tenant_id`, `business {handle, name}`, `provider`, `mode`, `status`, `verified_at`; oldest first, 200 at most).
  Approving stays `POST /admin/payments/accounts/{id}/enable` (allowlist, amount cap, reason, audit). No credentials are returned.
