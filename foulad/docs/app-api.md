# Foulad app API (iOS)

Base URL (development): `https://api.sedra.one/sedra/app` (the legacy `/foulad/app` path keeps working)

One app, three experiences, decided by the server from the signed-in account:

| `experience` from `GET /me` | Who | What the app shows |
| --- | --- | --- |
| `super_admin` | Emails in `FOULAD_SUPERADMIN_EMAILS` | All businesses, the seller waiting list, all approvals, create businesses and marketplaces |
| `merchant` | Members of a business (option a) or vendor seats in a marketplace (option b) | Their businesses only; vendors see only their own products, order lines and payouts |
| `applicant` | Anyone else | "Apply to sell" form, then the waiting-list status |

**Vendor seats and business-wide routes.** A marketplace vendor seat is refused (403 `forbidden`, `details.reason: vendor_seat`) on every business-wide read: the sales and finance reports, `customers` and `customers/{id}`, `entitlements`, `modules`, `sales-channels`, `setup`, `website`, `website/versions`, `vat` and `domains/{id}/check`; every route above viewer role is refused by `tenantFor`. Vendor seats never see subscription pricing, billing or payment information: `experience` returns `entitlements.plan: null` for them (features and limits stay). Vendor-aware routes (`dashboard`, `experience`, orders, products, inventory, expenses, payouts) return the vendor's own share only (`orders.get` carries no whole-order `paid_total` / `refunded_total`).

All responses are JSON, `Cache-Control: no-store`. Errors are always
`{ "ok": false, "status": "error", "error": { "code", "message", "details?" } }` with HTTP
401 (sign in again), 403, 404, 409, 429 or 400.

## Authentication

| Endpoint | Body | Notes |
| --- | --- | --- |
| `POST /auth/apple` | `identity_token`, `nonce` (raw), `full_name?`, `device_name?` | Pass `SHA256(nonce)` to `ASAuthorizationAppleIDRequest.nonce`; send the **raw** nonce here. `full_name` is only available on first Apple sign-in. |
| `POST /auth/google` | `id_token`, `nonce?`, `device_name?` | From GoogleSignIn-iOS `user.idToken.tokenString` (iOS client: nonce optional, compared as sent). A token for a Google **web** client needs the **raw** nonce, and the token's nonce must be its hex SHA-256, as for Apple. |
| `POST /auth/dev` | `secret`, `email` | Simulator and CI only. 404 unless the server has `FOULAD_DEV_AUTH_SECRET`. Never ship it in release builds. On production it accepts only reserved test addresses (`*.test`, `example.com`, …; otherwise `403 forbidden`, reason `test_accounts_only`), its sessions are never platform admin, and they see only test businesses. Real accounts sign in with Apple or Google. |
| `POST /auth/refresh` | `refresh_token` | Returns a **new** refresh token; the old one is dead. Reusing an old one revokes the session (theft detection). |
| `POST /auth/logout` | – | Revokes this device's session. |

Sign-in response: `{ access_token, token_type: "Bearer", expires_in: 1800, refresh_token }`.
Send `Authorization: Bearer <access_token>`; on 401, refresh once, then sign in again.

## Account

| Endpoint | Purpose |
| --- | --- |
| `GET /me` | `user`, `status` (`active`, `application_pending`, `application_rejected`, `no_access`), `experience`, `is_super_admin`, `businesses[]` (`tenant_id, handle, name, mode, role, vendor, currency_code, primary_color`), `application`, `pending_approvals`, `pending_applications` (super admin). Additive (2026-11-29): `routing` (route, reasons, phone, onboarding, pending invitations, pending verification) and per business `verification_status`, `can_transact`, `commercial_reason`. See [merchant-onboarding.md](merchant-onboarding.md).  **P0 2026-12-05:** `businesses[]` lists only businesses where the person holds a membership, platform administrators included (the platform-wide list is `GET /sedra/app/admin/tenants`); each business adds `pending_approvals` (a count). `pending_approvals` counts the active business (`?tenant=<id>`, or the only membership; otherwise 0); additive `business_context`. `is_super_admin` and `experience` still show the platform role, which grants no access to any business in merchant routes. |
| `POST /invitations/redeem` `{ code }` | Join with an invite code `SDR-XXXX-XXXX` (needed with Apple "Hide my email"; email invitations auto-accept on sign-in) |
| `GET /me/delete-request` | Account deletion preview (additive): `can_delete`, `blockers` (`sole_owner`, `platform_admin`), `shopper_account { linked, default, options }`, `erased`, `retained` codes. Changes nothing. |
| `POST /me/delete-request` `{ confirm: "DELETE", reauth?, delete_shopper_account?, shopper_token? }` | Delete my account. `delete_shopper_account` (optional, default false) also erases the linked shopper account and then requires `shopper_token` (fresh strong sign-in of that shopper; `403 shopper_token_required`, `invalid_shopper_token`, `shopper_step_up_required`); response adds `shopper_account: none\|retained\|deleted`. Financial, order and audit records are retained: [account-deletion.md](account-deletion.md). |
| `POST /push/register` `{ token, environment: sandbox\|production, app_version? }` | APNs device token (hex) |
| `POST /push/unregister` `{ token }` | On sign-out |

## Onboarding, phone and business verification (2026-11-29)

Self-service registration, merchant phone verification, the Sedra Business Registry, business verification, the
setup checklist and the commercial lock are specified in [merchant-onboarding.md](merchant-onboarding.md):
`/auth/phone`, `/auth/email/*`, `/me/phone`, `/me/customer-account`, `/onboarding*`,
`/businesses/{t}/verification*`, `/businesses/{t}/setup`, `/admin/verifications*`, `/admin/onboarding/*`, and the
public `/store/sedra/verification`. Self-service provisioning replaces the waiting list as the primary path; the
waiting list below keeps working.

Phone App Check (shopper `/sedra/customer/auth/phone/start` and `verify`): a fictional test number in a QA context (qa mode, a test business's key or a signed QA link) needs no `X-Firebase-AppCheck` token; a token that is sent is still verified, and real numbers, merchant sign-in and non-QA contexts still require it.

## Seller waiting list

| Endpoint | Purpose |
| --- | --- |
| `GET /marketplaces` | Marketplaces accepting vendors (for option b) |
| `POST /applications` | `kind: own_store \| marketplace_vendor`, `marketplace` (handle, for b), `business_name`, `business_name_ar?`, `category?`, `description?`, `phone?`, `website?`, `instagram?`, `commercial_registration?` |
| `GET /applications` | My applications + how many are pending in the queue |
| `POST /applications/:id/withdraw` | Withdraw while pending; additive `409` with `details.reason` `approval_in_progress` (retryable) while an administrator is deciding it |

## Business operations (merchants, vendors, super admin)

| Endpoint | Purpose |
| --- | --- |
| `GET /capabilities` | Every operation with JSON Schema input, required scope, minimum role, `vendor_aware`, `human_only`, `requires_approval`, `supports_dry_run` Additive (2026-12-27): optional `input_aliases` (`{ alias: input key }`) and `gateway_inputs` (input keys the MCP gateway carries itself) on operations whose input has a key named like a gateway argument (`reason`, `dry_run`). `input_schema` is unchanged and the existing keys are still accepted; an alias is renamed to its key before validation, and sending both with different values is 400 `invalid_input` with `details.reason = input_alias_conflict`. See [api.md](api.md). |
| `POST /invoke/:capability` `{ tenant, input, idempotency_key?, dry_run?, reason? }` | Run an operation as the signed-in human (same rules and audit as AI assistants). Writes need an `idempotency_key` (use a UUID per user action and reuse it on retry). |
| `GET /approvals?status=pending&tenant=&limit=&cursor=` | Approvals I may see (`can_decide` per item), newest first. `tenant` (id or handle) filters one business; `limit` 1-100 (default 100); `cursor` = `next_cursor` of the previous page. Additive response fields: `count` (total matching), `next_cursor` (null on the last page), `by_business[]` (`tenant_id, handle, name, pending`: pending approvals I may see per business, ignoring `status` and `tenant`, for a business filter). **Business context (P0 2026-12-05):** `approvals` lists the active business only (`tenant`, or the only membership); several memberships and no `tenant` gives an empty list with `business_context_required: true` (by_business still lists the per-business counts). Platform administrators see their own memberships only; the platform-wide list is `GET /sedra/app/admin/approvals`. Approvals of test businesses are listed to QA sessions only: a platform administrator or a real owner never sees them (also not in `/me` `pending_approvals`, notifications or briefs). See [contracts/approvals-qa-isolation.md](contracts/approvals-qa-isolation.md). |
| `POST /approvals/:id/decide` `{ decision: approve\|reject, reason? }` | Human decision; `reason` (max 500) is kept in the audit row of a rejection |

Useful capabilities for app screens: `reports.daily_briefing` (home screen),
`catalog.products.search/get/create/update`, `inventory.levels.list/set/bulk_set/export`, `orders.list/get`,
`orders.fulfillment.create`, `marketplace.vendor_orders.list`, `marketplace.payouts.summary`,
`team.members.list`, `team.invitations.create/list/revoke`, `team.members.remove`,
`promotions.*`, `storefront.content.*`, `marketplace.vendors.*` (operators).
Full list with schemas: [mcp-tool-catalog.md](mcp-tool-catalog.md) (same registry).

## Super admin

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/applications?status=pending[&include_test=1]` | Waiting list in queue order. QA applications are hidden unless `include_test=1` (rows carry `is_test`; `excluded_test_applications`). See [platform-metrics.md](platform-metrics.md). |
| `POST /admin/applications/:id/decide` `{ decision, note?, handle?, commission_rate? }` | Approve: own store gets a new business provisioned (sales channel, stock location, shipping, storefront key); marketplace vendor gets a vendor seat. The applicant becomes owner. Errors (additive `details.reason`, all `409`): `approval_in_progress` (retryable: another caller is deciding this application; try again), `approval_failed` (retryable: a step failed, nothing active is left without an owner; the same call can be repeated), `business_collision` (the business address belongs to another application; retryable), `business_setup_incomplete` (the earlier business setup could not be completed or discarded; an operator action, not retryable by the client), `application_changed` (the application was decided or withdrawn meanwhile), `applicant_account_deleted`. A rejected application's `result` is now `{}` (it was `null`); clients should treat both as empty. Additive response field `notices_pending: true`: the application IS decided, but its audit row or notices could not be written; repeating the same approve completes them (marker `result.notices_pending`, counted by the inspection report). | |
| `POST /admin/tenants` `{ handle, name, mode: single\|marketplace, default_locale }` | Create a business or a marketplace |
| `POST /admin/tenants/:id` `{ mode?, status?, accepting_vendors? }` | Switch to marketplace, suspend, open or close vendor applications |

## Push notifications

Sent (once APNs is configured) for: approval needed (managers/owners, vendor team for
vendor approvals, super admins); new seller application (super admins); application
decided (applicant); new order (business managers/owners; each vendor for its own lines).
Payload includes `type` (`approval`, `application`, `order`) and the relevant id for deep links.
Notifications about a test business (an approval, an order, ...) are sent to QA identities only; a real person never receives them, and the inbox, unread count and summary leave out any such rows already stored.

Grouped notifications (CORE-105, additive): every inbox item and push carries `tenant_id`, `severity`,
`requires_action`, `target {kind, id}` and `data.sender {key, display_name, role, avatar_ref}`. Pushes carry
`aps["thread-id"]`. The inbox adds `POST /notifications/unread`, mark read or unread by filter, and
`GET /notifications/summary`. Contract: [notifications.md](notifications.md).

Archive (additive, Build 16): `POST /notifications/archive { ids?, all?, tenant_id?, specialist?, before?, include_action_required? }` -> `{ archived }` archives my own inbox items (soft delete; they leave the list, unread count and summary). Pending approvals are skipped unless `include_action_required: true`. Another person's ids match nothing.

### Notifications list and summary: stable contract (verified against the code, 2026-12-02)

Both are the caller's own items only, at `/sedra/app/notifications` and `/sedra/app/notifications/summary` (the `/foulad/app` paths are the same handlers). Test businesses' rows are hidden from non-QA callers.

`GET /notifications?unread=1&requires_action=1&tenant_id=&specialist=&limit=&cursor=`, newest first. All parameters optional:

| Parameter | Behaviour |
| --- | --- |
| `limit` | integer 1-100, default 30. A missing, non-numeric or 0 value gives 30; above 100 is capped at 100 (never an error). |
| `cursor` | The previous page's `next_cursor`, opaque (a base64url time). A malformed cursor is 400 `invalid_input`. |
| `specialist` | One of `manager`, `sales`, `finance`, `inventory`, `marketing`, `support`, or `general` (Sedra's own). Any other value is 400 `invalid_input`. |
| `tenant_id` | A business id (`ten_...`), or `account` for account-level items. An unknown, foreign or hidden id is not an error: it matches none of your items and the page is empty. |
| `unread=1`, `requires_action=1` | Unread only; unresolved action-required only. |

Response `{ notifications[], unread_count, next_cursor }`. Stable: `notifications[].id, type, title, body, data, tenant_id (null = account), created_at, read_at, specialist (a key or null), severity, requires_action, action_resolved_at, target {kind, id}`, `next_cursor` (null on the last page) and `unread_count`. `origin` is present only on some rows (string or null) and `data` carries type-specific ids, so read only the keys you know. **Business context (P0 2026-12-05):** the list returns the ACTIVE business only: `tenant_id` (a business the caller is a member of, or `account`), or, without it, the caller's only membership. With several memberships and no `tenant_id` the response is empty with `business_context_required: true`; a business the caller is not a member of is empty. Additive `business_context` (the business id, `account`, or null). `unread_count` counts the active context (and `specialist` if given); `unread_count_all` is the caller's unread total over their own memberships (a count only). Platform notifications are not in this inbox: they are at `/sedra/app/admin/inbox` (same shape and actions; platform administrators only, audited). `/read`, `/unread` and `/archive` with `ids` act on the caller's own items in their businesses; with a filter (`all`, `tenant_id`, `specialist`, `before`) within the active context only.

`GET /notifications/summary?group_by=specialist|tenant&tenant_id=`. `group_by` defaults to `specialist`; any other value is 400 `invalid_input`. Additive (Build 16): optional `tenant_id` (`ten_...`, or `account`) scopes the counts to that business for your own items, exactly as the list's `tenant_id` does; an unknown or foreign id gives empty totals, never an error and never another person's counts. Without `tenant_id` the response is unchanged. Response:

```
{ group_by, groups: [{ key, unread, requires_action }], totals: { unread, requires_action } }
```

Stable: `group_by`, `groups[].key` (a specialist key or `general` for `specialist`; a `ten_...` id or `account` for `tenant`), `groups[].unread`, `groups[].requires_action`, `totals.unread`, `totals.requires_action`. `groups[]` carries an additional `tenant_id` (id or null) when `group_by=tenant`. Groups with nothing unread and nothing open are omitted, sorted by `requires_action` then `unread` descending; `requires_action` counts unresolved items whether or not read. Treat unknown fields as additive.

## Super-admin routes

Platform administration routes (`/sedra/app/admin/*`, super admins only) are documented in the private
repository `sfoulad/sedra-internal-contracts` (contract and route guide). They are intentionally not
described in public repositories, the developer portal or AI-readable exports.

## Theme Store v1 (additive, 2026-12-08)

Theme choice is closed by [ADR 0020](adr/0020-single-sedra-theme.md): only the Sedra theme, or the theme a website already has, can be set, previewed or applied; anything else is `409 conflict`, `details.reason: "theme_retired"` (validate: issue code `theme_retired` at `/theme_id`). Each theme in `website.themes.list` and `website.themes.get` gains `selectable` and `retired` (additive).

All under `/sedra/app/businesses/{t}/` (`/foulad` aliases too). Writes take `idempotency_key`; errors carry `details.reason`.

| Endpoint | Capability (role) | Notes |
| --- | --- | --- |
| `GET website/themes?collection&industry&modules=all\|any&favourites=true&cursor&limit` | `website.themes.list` (viewer) | Ten themes. Each: `name{en,ar}`, layout, modules, colours, fonts, variants, `is_current`, `is_favourite`, `is_new`, `recommended` + `reason_code` (`industry_match`), `compatibility{unsupported_sections[],missing_modules[]}`. `limit` at most 50, `next_cursor`. Unknown collection: 400 `unknown_collection`. |
| `GET website/themes/{id}?version` | `website.themes.get` (viewer) | Adds defaults, limits, starter section types, `versions[]`, `update_available`. 404 `theme_not_found`. |
| `PUT` / `DELETE website/themes/{id}/favourite` | `website.themes.favourite` (viewer, people only) | Idempotent; per person and business. |
| `POST website/preview-token { theme_id?, theme_version? }` | `website.preview_link` (manager) | With `theme_id`: the theme's starter built from the business's real products and categories. The draft and its revision are unchanged. A business has one preview token at a time: creating a new one (with or without `theme_id`) replaces the previous token and its theme choice, so an older preview link stops working. |
| `GET website/schedule` | `website.schedule.get` (viewer) | The scheduled publish (`snapshot_matches_draft`) and recent ones (published, void, cancelled, failed). |
| `POST website/schedule { run_at, if_revision, note? }` | `website.schedule_publish` (sensitive; owner in the app, approval for AI) | Freezes the current draft (and theme) at `if_revision`; publishes it at `run_at` (5 minutes to 90 days ahead) as an ordinary version, so rollback works as today. Any later draft or theme edit voids it at once (`snapshot_changed`, team notified); the job also publishes with a compare-and-swap, so a changed draft is never published. 400 `run_at_too_soon` / `run_at_too_far` / `invalid_run_at`; 409 `revision_conflict`, `schedule_exists`, `draft_incompatible`. |
| `POST website/schedule/cancel` | `website.schedule.cancel` (manager) | 404 `no_schedule`. |

`GET /sedra/app/website/schema` keeps every field Builds 12-15 decode. Additive per theme: `manifest_version`, `name_ar`, `description_ar`, `tags`, `limits`, `variants`; fonts add Instrument Sans, Fraunces and Readex Pro (Latin). `GET /store/sedra/site` adds `site.theme.manifest` (variants, limits, fonts); the live site uses the theme of its published version.

## Website settings: appearance, logo_dark, unavailable_products (additive 2026-12-02)

Three optional keys of the website configuration (`GET website`, `website.get`, `website.update_draft`, `GET website/schema`).
They travel the existing draft, preview and publish path and need no new endpoint. **Absent = the previous behaviour**: a
configuration without them parses, saves, publishes and renders exactly as before, and Core never writes a default into an
existing merchant's draft or published version. The one exception is `appearance`, whose absent value is now light
(owner decision 2026-12-02; see below).

| Key (JSON pointer) | Type | Default when absent | Meaning |
| --- | --- | --- | --- |
| `branding.appearance` (`/branding/appearance`) | `"light"` \| `"dark"` \| `"system"` | `light` | Colour appearance of the storefront. `light`: always light. `dark`: always dark. `system`: follows the shopper's device (the earlier automatic behaviour). Set on the page root as `data-theme`. There is no shopper-facing toggle. |
| `branding.logo_dark` (`/branding/logo_dark`) | https URL or `null` (a media-library URL, the same shape as `branding.logo_url`) | none | Logo for dark surfaces. Used when the storefront is dark (`dark`, or `system` on a dark device) and set. Without it the regular logo is shown on a light plate where the header follows the page background, so it stays visible. Not owned by the business profile (the profile still owns `logo_url`); AI-assisted changes may set it in the draft like any media field (`image_media_id` is not needed: it takes the library URL). |
| `catalog.unavailable_products` (`/catalog/unavailable_products`) | `"hide"` \| `"end"` \| `"show"` | `show` | What the storefront does with products that cannot be bought now. `show`: the earlier behaviour (available first in listings; hand-picked collections keep the merchant's order). `end`: sold-out products come after available ones on every surface. `hide`: sold-out products are left out of listings, search, collection rails, related products and the featured grid; a rail left empty is omitted. |

Rules:

- **Appearance default.** Stores with no `branding.appearance` render light. A phone in dark mode no longer turns such a store dark. A store that wants the earlier behaviour sets `system`. Apple: show the three values in the website editor's appearance control, with "Light" selected when the value is absent, and write the value only when the merchant changes it.
- **Direct product URLs** (`/products/<handle>`) keep working for sold-out products and show the sold-out state, whatever `unavailable_products` says. Checkout still refuses unavailable stock. Real stock is never changed by this setting. The setting hides products from storefront browsing only; the app, the API and the MCP tools still show every product.
- **Draft, preview, publish.** The keys are part of `draft`, `published`, `website.diff` (`catalog` is listed under `settings`; `branding` already was) and rollback snapshots. `website.update_draft` merges `branding` one level deep, so send only `{"branding": {"appearance": "dark"}}`; `catalog` is a whole top-level key (`{"catalog": {"unavailable_products": "hide"}}`). Both are accepted from AI-assisted callers (`AI_SITE_KEYS` gains `catalog`). Clear an optional key by sending `null` for `logo_dark` or by removing the key from the draft.
- **Validation.** Unknown values are refused with the usual `validation` issues (pointer `/branding/appearance`, `/catalog/unavailable_products`); `logo_dark` must be an https URL from the business's media library (`url_not_in_media_library` otherwise, as for `logo_url`).
- **Older clients** (Apple builds that predate these keys) keep working: they ignore unknown keys when reading and, when they send a whole `branding` or draft back, should preserve keys they do not know (the `website.update_draft` contract already says to send the whole top-level key).

## Website unpublish and republish (D8, additive 2026-12-01)

Contract: `docs/contracts/website-unpublish.md`. Under `/sedra/app/businesses/{t}/website` (`/foulad` aliases too).

| Endpoint | Capability (role) | Notes |
| --- | --- | --- |
| `POST website/unpublish { note?, dry_run? }` | `website.unpublish` (sensitive; owner in the app, approval for AI) | Takes the published website offline: the storefront shows a bilingual "temporarily closed" page (503 + Retry-After) and the online store takes no new orders or bookings (403 `website_unpublished`). The published version, the draft and the history are kept. Voids a scheduled publish. Idempotent (`changed: false`). 409 `never_published`. |
| `POST website/republish { dry_run? }` | `website.republish` (sensitive; owner in the app, approval for AI) | Brings the website back exactly as the last published version (no new version; the draft is not published). Plan checks as for publishing. Idempotent. |

Reads add `published_state` (`live`, `unpublished`, `never_published`), `unpublished_at` and `unpublished_by` to
`GET website`, `website.get` and `website.status`; `website.status.published` is false while offline. A person's
publish or rollback while offline also brings the website back online (`website.publish` preview:
`brings_website_online`). Scheduling while offline: 409 `website_unpublished`. Notification type `website_status`.

## Merchant experience (Sedra app build 5, 2026-11-29)

All additive. Send `X-Sedra-Context: merchant` for Merchant View (see api.md).

| Endpoint / capability | Notes |
| --- | --- |
| `GET/POST /businesses/{t}/website/address`, `GET /website-address?address=&tenant=` | Free sedra.one address (owner changes it). |
| `GET /businesses/{t}/dashboard?from&to&timezone&environment` | Per-currency today and period sales with average order value, counts, and `attention[]` (unfulfilled_orders, pending_payments, low_stock, out_of_stock, upcoming_bookings, marketplace_application, domain_issue, subscription_issue). Merchant sales, never Sedra revenue; production by default. |
| `POST /businesses/{t}/media` | Logo, banner or product photo: PNG/JPEG/WebP checked by content, at most 5 MB, stored on media.sedra.one under the business. HEIC must be converted to JPEG by the app. |
| `GET/POST /businesses/{t}/api-clients`, `POST …/{id}/revoke` | Owners issue AI or integration credentials for their own business (not vendor seats). Token returned once. Internal contract only. |
| `GET /me` `businesses[].permissions`, `GET /businesses/{t}/experience` `permissions`, `tenant.config.get` `your_permissions` (additive, Build 16) | My own effective business permissions: `{ "<key>": { allowed, source } }` for `payments.record`, `payments.confirm`, `payments.refund_record`, `payments.reverse`, `expenses.record`. `source`: `owner`, `granted_or_revoked` (a per-person override), `role_default`, `vendor_seat`, `machine`, `none`. Same shape as `team.members.list`, but readable by every member about themselves only; the server still enforces (403 `forbidden`, `details.reason: missing_permission`, `details.permission`). Hide or disable a button when `allowed` is false; unknown keys are ignored. |
| `orders.list` | Filters `q`, `payment_status`, `fulfillment_status`, `channel` (website/marketplace/vending/manual), `from`/`to`, `environment`; per order `channel`, `sales_channel`, `is_sandbox`. |
| `orders.get` | Adds `history[]`, `payments[]` with status, `refunds[]`, `tax_total`/`taxes`, `discounts[]` (codes), `shipping_methods[]`, `items_detail[]`, and the full `ship_to` for operators and above. Vendor seats see only their own lines, and no whole-order `paid_total` / `refunded_total` (omitted). |
| `orders.create` | Assisted or offline order (the offline path; guest checkout is prohibited online, 2026-12-04): `customer_id` of an existing customer, or `contact` (phone and/or email, entered by signed-in staff; `guest` is a deprecated alias). Linked to a customer only by a VERIFIED contact of a customer this business already has, otherwise flagged `staff_recorded` (the response is identical to no match). Created pending and NOT PAID, stock reserved. Nothing records payment. |
| `bookings.hold` / `bookings.confirm` (staff-assisted bookings, interim rules 2026-12-04) | API credentials, AI connections and devices send `customer_id` of a customer already linked to the business; `contact` and `guest` are refused with 403 `staff_only`, and a missing or unlinked customer with 409 `customer_identification_required`. Signed-in staff may also send `contact { name?, email?, phone? }` (the deprecated `guest` is accepted, the shipped app sends it; a phone or an email is required): a verified contact of a customer already linked to the business links the booking, anything else records it as `staff_recorded` with an identical response. A `staff_recorded` booking never takes an online payment (409 `staff_recorded_no_online_payment`), is invisible to shopper routes, is confirmed without online money (record payment with `payments.record`) and is never attached to a customer account. The booking view adds `identity` (`customer`, `staff_recorded`, `legacy_guest`). `bookings.confirm` keeps its input. Reschedule and reassign keep the booking's identity. The next Apple build adds a customer picker and a controlled walk-in process, then the contract becomes strict. Contract: [staff-booking-identification](contracts/staff-booking-identification.md). |
| `orders.cancel` | Reason required; refused while a captured payment is unrefunded (refund first, which needs approval). Never moves money. |
| `orders.accept` / `orders.prepare` / `orders.ready` (additive, 2026-12-01) | Preparation steps placed -> accepted -> preparing -> ready (`ready_for`: pickup or dispatch). Operator role, vendor-aware (a vendor seat moves its own share), idempotency key, dry_run, audited. Repeating the current step returns `already: true`; otherwise 409 `invalid_transition` (`current_status`, `allowed_next`) or `order_canceled`. Fulfilment implies ready and works from any step; reject = `orders.cancel` with a reason. `orders.get` / `orders.list` add `preparation_status` and `preparation` (timestamps), `history[]` adds accepted, preparing and ready, and `orders.list` filters by `preparation_status`. Contract: `docs/contracts/order-preparation-states.md`. |
| `orders.customer_requests.list` / `.get` / `.update` / `.decide` (additive, D1) | Shoppers' cancellation and return requests, tracked `requested -> in_review -> accepted \| declined -> resolved` with history (who, when, why) and internal notes. Assigned by role key: cancel -> `sales`, return -> `support` (names from the specialist identity endpoint). `list`/`get` viewer and vendor-aware (vendor seats: own orders, no notes); `update` (in_review, note) operator, open to AI assistants; `decide` (accept, decline, resolve; reason required) manager and a proposal for AI assistants. Accepting a cancellation runs `orders.cancel` and resolves the request. `orders.get` / `orders.list` add `customer_requests[]` and `open_customer_requests`. Notification type `customer_request` (requires action until a person acts). Contract: `docs/contracts/customer-requests.md`. |
| `catalog.products.validate_text` (additive, D12) | Dry-run validate target for product text (`marketing.product_description_draft@1`). Input `{ id?, title?, title_ar?, description?, description_ar? }` (at least one text; `id` = a product of this business, to report `changes`). Read-only, operator and above, vendor-aware, AI may call it. Returns `{ valid, issues[], warnings[], limits, changes, product_id, normalized_patch }`, issues/warnings `{ pointer, code, message }`. Issues (text refused): `unsafe_markup`, `unsafe_url`, `unsafe_css`, `unsafe_template`, `unsafe_character`, `forbidden_key`, `too_long`, `required` (empty title), `nothing_to_validate`. Warnings (person decides): `short_description` (<30), `long_for_mobile` (>1200), `all_caps`, `repeated_punctuation`, `contains_link`, `contains_contact_details`, `same_as_title`, `empty_description`, `not_arabic`, `not_english`, `no_change`. Limits: title 200, description 5000. Save `normalized_patch` with `catalog.products.update`. Another business's `id` is `not_found`. Contract: `docs/contracts/product-text-validation.md`. |
| `catalog.products.search` / `get` | Filters `category_id`, `stock`, `channel`; per product `images`, `options`, `total_stock`, `stock_state`, `marketplace_listing_status`; per variant `stock`, `stock_state`, `options`. |
| `catalog.products.update` | Accepts `images` (full ordered list). |
| `catalog.variants.create` / `update` / `delete` | Variations with options such as `{"Size":"M"}`; delete is sensitive (approval) and never removes the last variant. |
| `team.members.set_role` | Owners only; not your own role; never the last owner. |
| `delivery.options.list` / `create` / `update` / `delete` | Delivery fees and pickup points shown at checkout. Each option: `id`, `kind` (delivery or pickup), `name`, `name_ar`, `description`, `amount` (up to 3 decimals; normally in the business currency), `currency_code` (the currency of that `amount`: the business currency, or the currency of the price used when the option has none in the business currency; `amount` is `null` with no price; amounts in different currencies are never added or compared; additive 2026-12-30), `enabled`, and `pickup` {name, address, city, hours, phone, map_url} for pickup points. Managers and owners change them. `enabled:false` hides an option but keeps it. The last enabled option cannot be removed. Stock still ships from the business's stock location. |
| `GET/POST /businesses/{t}/profile`, `business.profile.get` / `update` (additive, 2026-12-01) | Central business profile, the single source of the business's public identity: trading name, legal name, legal entity type, CR number and branch, registered address, public contact (phone, WhatsApp, email, address), opening hours, logo and favicon (media library asset ids), social links. Each field has `value`, `status` (verified / unverified / lapsed / missing) and `source`. GET: viewers. POST: public identity managers and owners; legal identity and industry owners only (`owner_only`); values entered are always unverified (only business verification verifies). The earlier `{ industry }` body is unchanged. Contract: [contracts/business-profile.md](contracts/business-profile.md). The storefront payload adds `site.business`. |
| `GET/POST /businesses/{t}/vat` | VAT registration `{ registered, number }` (also `vat` in `checkout.settings.get`). Once the Bahrain tax region uses the Sedra VAT provider (release 2), VAT (10 %, prices exclusive) is added only for registered businesses; until then VAT is charged as before. The default is not registered. POST `{ registered: boolean, number?: string \| null }`: owners only (not AI), audited without the number; registering needs `number`, the 15-digit NBR VAT account number (spaces and hyphens ignored; else 400 `invalid_vat_number` / `vat_number_required`). Orders already placed keep their tax. |
| `payments.offline_methods.get` / `set`, `GET/POST /businesses/{t}/payments/offline-methods` | Offline methods (cash_on_delivery, cash_at_pickup, bank_transfer, card_terminal, cash_in_store): `enabled`, `offer_at_checkout`, `offered_at_checkout`, `label_en/ar`, `instructions_en/ar`, and `bank` {bank_name, account_name, iban, swift, reference_instructions_en/ar} for transfers. Owners change them. |
| `payments.record` | `{ order_id \| booking_id, amount, method, reference?, received_at?, note?, attachment? {data_base64, filename}, allow_duplicate? }` returns `{ record, balance }`. 409 reasons: `exceeds_outstanding`, `nothing_outstanding`, `duplicate_reference`, `possible_duplicate`, `received_at_in_future`, `target_canceled`. Permission `payments.record`; people only. |
| `payments.refund_record`, `payments.reverse`, `payments.confirm`, `payments.records.attach`, `payments.records.list` | Offline refund (note required, offline money only), reversal (reason; original kept; owners by default), confirmation, receipt, and ledger with `balance` {total, original_total, paid, refunded, outstanding, payment_state, awaiting_offline_method}. Receipts: `GET /businesses/{t}/payments/records/{id}/attachment`. |
| `orders.returns.confirm_receipt` (additive 2026-12-23), `POST /sedra/app/invoke/orders.returns.confirm_receipt` | Confirms that a customer's returned goods physically arrived: `{ return_id, lines: [{ item_id, received_quantity, damaged_quantity }], location_id?, note? }`, `idempotency_key` required, `dry_run` supported. People only (not AI, MCP, integrations, devices, or an administrator acting as a business), permission `orders.returns.receive` (owners; a manager or operator only when an owner grants it per person). Received plus damaged equals what the customer returned, for every line, in one receipt; received units go back into stock, damaged ones do not. Refusals (409 `details.reason`): `already_received`, `over_receipt`, `partial_receipt_unsupported`, `return_canceled`, `order_not_returnable`, `return_not_receivable`, `receipt_in_progress`, `location_required`, `return_location_mismatch`; another business's return is `404`. Result: `return_id`, `order_id`, `status`, `fully_received`, `confirmed_by`, `confirmed_at`, `request_id`, `lines[]`. |
| `team.permissions.list` / `set` | Business permissions (`payments.record`, `payments.confirm`, `payments.refund_record`, `payments.reverse`, `orders.returns.receive`, `expenses.record`) with default roles. Owners grant or withdraw per member (`allowed: true\|false\|null`). `team.members.list` adds `permissions`. |
| `orders.get` (additive) | `payment_summary` (same as balance), `payment_records[]`; each payment has `source` (gateway, offline or sandbox), `verification` (provider_verified, manually_recorded or test), `method` and `captured_amount`. Offline payments have status awaiting_payment, partially_recorded or recorded. History adds offline_payment_selected, payment_recorded, refund_recorded and payment_record_reversed with the actor. `paid_total` and `refunded_total` now come from the order summary (they read 0 before). |
| `orders.get` / `orders.list` / reconciliation (additive, Build 15) | `orders.get` adds `item_subtotal`, `shipping_subtotal` and `discount_subtotal` (Medusa's computed totals, order currency, same units as `total`; vendor seats: their share). `orders.list` rows add `payment_summary` (same object as `orders.get`; not for vendor seats). `GET payments/reconciliation` and `finance.reconciliation` accept `cursor` and add `count` and `next_cursor`. Contract: `docs/contracts/order-totals-and-reconciliation-paging.md`. |
| `GET /businesses/{t}/modules`, `business.modules.list` (additive, 2026-12-05) | Each module adds `label`: `available`, `beta` or `coming` (planned module -> `coming`, preview -> `beta`, otherwise `available`). `beta` stays the boolean of preview; `status` and `availability` are unchanged. Show the label as a badge; a `coming` module cannot be enabled (`can_enable: false`). |
| Dashboard (additive) | `attention` adds `awaiting_offline_payment` {count, target: {type: "orders", ids}}. |
| `finance.expenses.create` / `update` / `delete` / `list` / `get` / `summary`, `GET/POST /businesses/{t}/finance/expenses`, `GET …/finance/expenses/summary`, `GET/PATCH/DELETE …/finance/expenses/{id}`, `GET …/finance/expenses/{id}/attachment` | Additive (2026-12-01). Business expenses in the business currency (BHD 3 decimals; amounts returned as decimal strings): `date` (YYYY-MM-DD), `category` (inventory_purchase, rent, salaries, utilities, marketing, delivery, fees, equipment, other), `payment_method` (cash, bank_transfer, card, other), `supplier`, `description`, receipt. Writes need permission `expenses.record` (default manager); AI writes are proposals. Reads: managers and owners. Edits keep a history (`if_revision`, 409 `revision_conflict`); delete is soft. The sales report adds `expenses_total` and `net_before_tax` per currency and an `expenses` block for managers and owners. Full contract: `docs/contracts/merchant-expenses.md`. |

## Bulk stock update (additive, 2026-12-01)

| Endpoint / capability | Notes |
| --- | --- |
| `inventory.levels.bulk_set` | Up to 500 rows `{ variant_id \| sku, location_id? \| location_code?, stocked_quantity \| adjust_by }`; default stock location when none is given. `dry_run` returns before/after/errors per row. All or nothing; never below zero or reserved stock (`below_reserved`). One audit row per batch. Operators and up; vendor seats only their own products. |
| `POST /businesses/{t}/inventory/import` | CSV import in two calls: `{ csv \| csv_base64 }` returns the preview and a `preview_token` (30 min, same person and business); `{ preview_token }` applies it (replays return `status: "replayed"`). UTF-8, Arabic headers and digits, at most 500 rows and 512 KB. |
| `GET /businesses/{t}/inventory/export` (`inventory.levels.export`) | Current stock as a CSV file (or `format=json`) for round-trip editing. Viewers and up. |

Contract with request and response shapes and en/ar errors: [contracts/inventory-bulk-update.md](contracts/inventory-bulk-update.md).

Recording a manual or pay-at-location payment ("mark paid") is not available: it needs an owner decision because it records money without a gateway confirmation.

## Commerce Calendar and campaigns (D5, additive 2026-12-01, behind `SEDRA_CAMPAIGNS`)

On by default (owner directive 2026-12-05). Kill switch `SEDRA_DISABLE_CAMPAIGNS=1`: while it is set every route below answers 403 `feature_disabled`,
the capabilities are not listed and `GET /store/sedra/site` has no `campaign` field. Paths are under
`/sedra/app/businesses/{tenant}/` (the `/foulad` aliases behave identically). Writes take `idempotency_key` (one
UUID per user action) and `dry_run`; errors use the standard envelope with `details.reason`.

| Route | Capability | Role |
| --- | --- | --- |
| `GET calendar/upcoming?from&to&country` | `calendar.upcoming` | viewer |
| `GET calendar/preferences` · `PUT calendar/preferences` | `calendar.preferences.get` / `.set` | viewer / manager |
| `POST calendar/events` · `DELETE calendar/events/{id}` | `calendar.events.create` / `.delete` | manager |
| `GET campaigns/packs` | `campaigns.packs.list` | viewer |
| `GET campaigns?state&limit` · `GET campaigns/{id}` · `GET campaigns/{id}/history` | `campaigns.list` / `.get` / `.history` | viewer |
| `POST campaigns` (draft) · `PATCH campaigns/{id}` (`if_revision`) | `campaigns.create` / `.update` | manager |
| `POST campaigns/{id}/preview-token` | `campaigns.preview_link` | manager |
| `POST campaigns/{id}/schedule { if_revision }` | `campaigns.schedule` (sensitive) | **owner** in the app, like `website/publish` |
| `POST campaigns/{id}/cancel { reason }` · `POST campaigns/{id}/retry` | `campaigns.cancel` / `.retry` | manager |

- **Calendar.** Dataset v1 (`lib/foulad/calendar/events.v1.json`) is GCC-first; occurrences are kept 18 months
  ahead per country and timezone. Hijri dates are computed locally (ICU Umm al-Qura) and returned with
  `status: "tentative"` until a platform administrator confirms them. Each item carries `starts_on`/`ends_on`
  (local days), `starts_at`/`ends_at` (the campaign window: first day 00:00 to the day after the last day 00:00),
  `status`, `confidence`, `tier`, `days_until`, `in_lead_window` and `suggested_packs`. The business's own events
  (`source: "merchant"`) and its anniversary on Sedra are included. Preferences default to the business country,
  then the rest of the GCC.
- **Campaign states:** `draft → pending_approval → scheduled → active → expired`; `scheduled|active → cancelled`;
  `scheduled → failed → scheduled` (a person retries). Any edit returns the campaign to `draft` and voids the
  approval (`approved: null`); a running campaign cannot be edited (409 `invalid_state`).
- **Reasons:** 409 `revision_conflict` (stale `if_revision` on PATCH), 409 `snapshot_changed` (schedule of a
  revision that is no longer current, or an assistant's request that went stale), 409 `campaign_overlap` (another
  scheduled or active campaign in the period; details name it), 409 `website_unpublished`, 409 `window_passed`,
  400 `invalid_overlay` (with JSON-pointer `issues`), 400 `accent_contrast`, 400 `window_required`,
  400 `window_too_long` (45 days), 409 `occurrence_cancelled`. Campaign views carry `occurrence_status` (confirmed,
  tentative or cancelled) when the campaign comes from the calendar.
- **Overlay** (outside `SiteConfig`; the draft, published website and versions are never written):
  `announcement {en,ar}` ≤ 90 characters, optional `accent` (only if white or near-black text reaches 4.5:1;
  `on_accent` gives that colour), optional `banner {title, subtitle?, image_url? (media.sedra.one only), cta?
  {label, href: /products… or /categories…}}` (shown below the hero, at most 140 px tall at 375 px wide),
  optional `featured {title?, source: merchant_pick|newest_in_stock|category, product_ids ≤ 8, category_id?}`.
- **Scheduling is the approval.** The owner's schedule call approves exactly `if_revision`. For assistants
  (MCP/API) `campaigns.schedule` creates an approval request (kind `website_publish`, target
  `{type: "campaign", id}`); the campaign shows `pending_approval`; a manager or owner approves it under
  `approvals/{id}/decide`. Cancel and retry by an assistant also only create approval requests.
- **Running.** The `sedra-campaigns` job (every 5 minutes) activates due campaigns after re-validating them
  (3 attempts 5 minutes apart, then `failed` with a critical `campaign` notification) and expires ended ones.
  The storefront check is at read time, so the overlay starts and ends on time even if the job is late or stopped.
- **Store route.** `GET /store/sedra/site` adds `site.campaign`: `null` or
  `{ id, overlay, on_accent, starts_at, ends_at, limits: { banner_max_height_mobile_px } }`, only while the campaign
  is scheduled or active, now is inside its window and the content is the approved snapshot (edge cache ≤ 60 s).
  `?campaign_preview=<token>` (from `preview-token`) returns one campaign's overlay whatever its dates (`no-store`);
  an invalid or expired token returns `campaign: null`, never an error. The overlay is hidden while its activation
  checks fail. The storefront edge never serves the site stale, so a cancel shows within about 60 s.
- Hijri confirmation is a private platform-admin route (documented in sedra-internal-contracts).

### Campaign opportunities (D6, additive 2026-12-01, behind `SEDRA_CAMPAIGNS`)

The marketing specialist's recommendation (specialist key `marketing`; display names are the business's own). It is
deterministic: no AI runs, and it works with `SEDRA_LIVING_OFFICE` and `SEDRA_BUSINESS_WORKSPACE` off.

| Route | Capability | Role |
| --- | --- | --- |
| `GET campaigns/opportunities?status&limit` (default `status=open`) · `GET campaigns/opportunities/{id}` | `campaigns.opportunities.list` / `.get` | viewer |
| `POST campaigns/opportunities/{id}/convert { title? }` | `campaigns.opportunities.convert` | manager (assistants too: it only creates a draft) |
| `POST campaigns/opportunities/{id}/dismiss { reason? }` | `campaigns.opportunities.dismiss` | manager, people only (not offered to assistants) |

- **When.** The `sedra-campaign-opportunities` job (every 15 minutes; building runs once a day) creates ONE
  opportunity per business and calendar occurrence (unique on business + occurrence) when the occurrence is in the
  business's countries (its own country only while it never set preferences; one per event, own country first),
  inside its lead days, at least one day ahead and not cancelled. States: `open → dismissed | converted | expired`
  (open ones expire when the event ends).
- **Proposal** (built only from the business's data, read through the existing reports): `lines[]` with
  `{key, specialist, text{en,ar}, evidence[]}` for `inventory`, `sales`, `finance`, `manager` and `marketing`;
  `products[]` (at most 8: best sellers of the last 90 days first, then last year's event sellers when there were
  orders, then the newest; each with `availability` `in_stock` or `untracked`, `available_quantity`, units and
  `evidence[]`; an out-of-stock or unpublished product is never proposed); `offer` (`null` unless
  `max_discount_pct` > 0, then `{type: "percentage", up_to_pct, margin: "unknown", created: false}`); `pack`,
  `theme {current_theme_id, keep_design: true, accent, on_accent}`, `overlay` (the draft overlay convert will use;
  copy from the pack, or a curated en/ar template naming the event), `objective`, `priority_rule`, and the
  `evidence[]` list `{id, source (capability), summary, data, as_of}` every line cites. Priority: tier 1/2/3 = 3/2/1,
  ≤ 7 days left +2, ≤ 14 +1, not ready (website unpublished or nothing available) +1; high ≥ 4, medium 2-3,
  low ≤ 1. Test businesses read their sandbox orders (`evidence.sales_90d.data.environment: "sandbox"`).
- **Convert** creates a DRAFT campaign through `campaigns.create` (same checks and audit) with the pack, the
  occurrence window and the products still available (re-checked; sold-out ones are returned in
  `dropped_out_of_stock`). Returns `{opportunity, campaign_id, campaign, dropped_out_of_stock}`; repeating it returns
  the same campaign (`replayed: true`). Nothing is scheduled, published or discounted. 409 `invalid_state` for a
  dismissed or expired opportunity.
- **Dismiss** is idempotent; 409 `invalid_state` for a converted or expired opportunity.
- **Notifications** (type `campaign_opportunity`, sender `marketing`): one at creation (`status: "open"`) and one
  day-before reminder at 10:00 business time (`status: "reminder"`, warning) if the opportunity is still open, or was
  converted and its campaign is still unscheduled (then the data carries `campaign_id`). Both are sent exactly once
  across workers. See [notifications.md](notifications.md).
- Never invented: availability, margins, statistics, testimonials or forecasts. No customer messages.

## On-device AI (Apple Foundation Models), additive (2026-12-01)

Full contract: [contracts/apple-fm.md](contracts/apple-fm.md). `GET /website/generation-schema`, `POST /businesses/{t}/website/validate`
(writes nothing), `GET /businesses/{t}/ai/device-tools`, `GET /businesses/{t}/ai/routing`, `GET/POST /businesses/{t}/ai/device-usage`.
`POST /businesses/{t}/website/draft` and `website.update_draft` accept an optional `assisted_by`; AI-assisted writes are validated in full
first (400 `draft_validation_failed`). Nothing else changes.
