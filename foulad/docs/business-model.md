# Sedra business model

This document is the authoritative description of the main Sedra concepts and how they relate. Each concept maps to records that already exist; Sedra adds as few new tables as possible.

| Concept | Record | Relationship |
| --- | --- | --- |
| Business (merchant) | `foulad_tenant` | Root of everything a merchant owns. One business has one storefront. |
| Business owner | `foulad_tenant_member` with role `owner` | A Sedra user. A business can have several owners. |
| Employees and memberships | `foulad_tenant_member` (`viewer` < `operator` < `manager` < `owner`, with an optional `vendor_id` scope) | One Sedra user can belong to many businesses. |
| Sedra user | Medusa `user` + `foulad_app_identity` (Apple, Google) + `foulad_app_session` | One person, several sign-in methods, rotating sessions. |
| Storefront | `foulad_website` (one per business) + `foulad_domain` hostnames | One to one with the business. Kept that way until multiple storefronts are genuinely needed (the `limits.stores` entitlement is recorded but not enforced). |
| Business features | `foulad_business_module` (catalog in `business-modules.ts`) | What the business offers: physical products, services and bookings, vending, and so on. |
| Subscription plan | `foulad_plan` (versioned). The business's `settings.plan_code` points to it | Classified as `commercial`, `sandbox`, `internal_test` or `development`. Only active commercial plans are `offerable`. |
| Entitlements | plan entitlements + `foulad_entitlement_override` (custom allowances) | What the plan allows. Catalog: `GET /sedra/app/admin/entitlements/catalog`. |
| Sales channels | Medusa `sales_channel` linked to the business + derived channel list | Where the business sells. See below. |
| Marketplace participation | `foulad_marketplace_participation` + `foulad_marketplace_listing` | An independent business that also sells selected items in a marketplace. |
| Marketplace operator | A business with `mode = "marketplace"` and the `marketplace` module | Hosts other sellers. The Sedra Marketplace is the operator flagged `settings.sedra_marketplace` (default handle `foulad-market`). |
| Marketplace vendor | `foulad_vendor` inside the operator business | One per seller. A participating business gets one when it is approved. |
| Customers | Medusa `customer` (one platform identity) linked to businesses via `foulad_tenant_customer` | One customer, many business relationships. See [customers](customers.md). |
| Payment accounts | `foulad_merchant_payment_account` (encrypted, per business, provider and mode) | Merchant money. Separate from Sedra billing. |
| Financial records | Medusa orders and payments; `foulad_booking`; `foulad_vendor_order`; `foulad_billing_*` | Three reporting domains: merchant sales, marketplace commissions, Sedra platform revenue. See [finance](finance.md). |
| Devices | `foulad_device` with its own sales channel and stock location | A selling channel of the business. |

## Three selling roles

A business can hold any combination of these roles:

1. **Independent merchant.** It sells its own products or services on its own website. This is true when `commerce.physical` or `reservations` is active.
2. **Marketplace participant.** It is an independent merchant that also lists items in a marketplace. This is true when at least one participation is `approved`. Joining a marketplace never changes `mode`. The business keeps its website, catalog, stock and customers. Listed products are not copied: the same product joins the marketplace's sales channel, and the business's stock locations serve that channel, so Medusa reservations prevent overselling. Listed services book against the business's own staff and resources, so the booking engine prevents double-booking on every channel.
3. **Marketplace operator.** It hosts other sellers. This is true when `mode = "marketplace"`. The mode switch (`POST /sedra/app/admin/tenants/{id} {mode}`) is an advanced operator setting. It is not the way to join a marketplace.

`GET /sedra/app/businesses/{tenant}/sales-channels` returns:
- the channel list; each channel has an `id`, a `kind`, a `status` (`available`, `preview` or `planned`), `active`, an `approval_status` and `actions`,
- `business_roles`,
- `marketplace_operator`.

`GET /experience` returns the same fields.

## Participation lifecycle

1. Apply: the owner, or a platform admin on the owner's behalf, calls `POST /sedra/app/businesses/{merchant}/marketplace/participations {marketplace}`.
2. Decide: the operator, or a platform admin, calls `POST /sedra/app/businesses/{marketplace}/marketplace/operator/participants/{id}/decide {approve, commission_rate}`.
   Every application is also filed as an approval request on the marketplace (capability `marketplace.participants.approve`, valid 30 days), so it appears in the operator's and platform admins' Approvals list. Approving it admits the business at its commission rate, as the approving person. Rejecting it rejects the application. Deciding or withdrawing the application by another path closes the request.
3. List items: `POST /sedra/app/businesses/{merchant}/marketplace/listings {participation_id, kind, item_id}` creates a listing with status `pending_review`. The operator then moderates it, which publishes or rejects it.
4. Unpublish: `POST /sedra/app/businesses/{merchant}/marketplace/listings/{id}/unpublish`. To leave the marketplace, withdraw the participation.

Automatic listing of products: once a participation is approved, every published product of the merchant is listed in the marketplace without a submission or moderation step (same product, same stock; the product is linked to the marketplace sales channel and the merchant's vendor). Listings are written with status `published` and `decided_by` `system:auto_listing`. It runs on approval and on `product.created`, `product.updated` and `product.deleted`: a newly published product is listed, a product that is no longer published (or is deleted) is unpublished.
- Operator decisions win: a rejected listing, or one unpublished by a person (operator or merchant), is never relisted automatically. A listing unpublished by the system (product no longer published, or participation withdrawn/suspended, recorded as `decided_by` `system:participation`, note `participation_<status>`) is relisted when the product is published or the participation is approved again.
- Services are not automatic: they still go through `POST .../marketplace/listings` and moderation. Manual product submission remains possible. No new routes or contract fields.

Platform directory: `GET /sedra/app/admin/marketplace/participations`.

## Commission records

Each marketplace order share (`foulad_vendor_order`) stores these fields at order time:
- `commission_rate`,
- `commission_basis` (the vendor line subtotal),
- `commission_recipient` (`sedra` for the Sedra Marketplace, `operator` for a marketplace run by a merchant),
- `settlement_status` (`pending`, then `payable`, then `settled`; `reversed` if the order is canceled).

Because these values are stored on the share, changing a commission rate later never rewrites past records. `settled` is set only once a payout is confirmed with a reference.

## Commercial and test businesses

The commercial businesses are **Foulad Store**, **Midad Store** and the **Sedra Marketplace**. Automated tests never write to them.

Test businesses (`is_test_business: true`): the permanent QA businesses `qa-shop`, `qa-market` (the QA marketplace the suites use for vendors, orders and participations) and `qa-sedra-app-1` (Sedra-App's QA business), and businesses the suites create through applications or onboarding, which are created as test businesses. `noqat` and `arab-backup` are real Foulad businesses that are not migrating to Sedra and are not test businesses (owner decision 2026-11-30): automated tests never use them, and their external websites and services are unaffected. A platform admin sets the flag with `POST /sedra/app/admin/tenants/{id} {test_business}`, which is audited. A `qa-` handle can never be unflagged, and the Sedra Marketplace can never be flagged.

Test businesses:
- are excluded from production reports, dashboards and merchant counts;
- have no public website: site resolution returns 404, and the marketplace directory never lists them;
- never mix with real businesses in a marketplace (`409 test_business_mismatch`);
- are reported to the apps and storefronts as `is_test_business`.

The flag only hides; it never deletes records.
