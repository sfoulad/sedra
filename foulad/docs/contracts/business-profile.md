# Business profile contract (Core side)

Status: implemented on branch `feat/business-profile` (2026-12-01). Everything is additive and optional: no existing
field, route or behaviour changes, and an incomplete profile never blocks checkout or publishing.
Owner of the app side: Sedra-Apple.

The business profile is the single source of truth for a business's public identity. It is reused by the storefront
(contact, footer, logo, favicon, social links), the legal pages (tokens), the Sedra app and AI assistants (MCP).

All app routes are under `/sedra/app` (the `/foulad/app` aliases behave identically). Errors use the standard
envelope; branch on `details.reason`.

## Endpoints

| Route | Capability (min role) | Request | Response |
| --- | --- | --- | --- |
| `GET /businesses/{t}/profile` | `business.profile.get` (viewer; scope `platform:read`) | none | the profile (below) |
| `POST /businesses/{t}/profile` | `business.profile.update` (manager; scope `storefront:write`) | any subset of the fields below, plus optional `idempotency_key` and `dry_run: true` | `{ tenant_id, industry, changed: ["contact.phone", ...], profile }`; dry run: `{ preview: { will_change, legal_identity, requires_owner, values_are_verified: false } }` |

Both are also reachable through `POST /sedra/app/invoke/{capability}`, the Agent API and MCP (`business_profile_get`,
`business_profile_update`). `business.profile.get` is one of the on-device model tools (`GET ai/device-tools`): it
is business-public information with no restricted data.

The earlier body `{ industry }` (owner) and its `industry` response field are unchanged.

## Update body

Every key is optional; give at least one. `null` clears a value. Localized texts are `{ en?, ar? }` (at least one).

| Field | Type | Who |
| --- | --- | --- |
| `trading_name` | `{en, ar}`, max 80 | manager, owner |
| `contact` | `{ phone?, whatsapp?, email?, address?: {en, ar} }` (each nullable; phone digits, spaces, `+`, `-`, brackets) | manager, owner |
| `opening_hours` | `{en, ar}`, max 500 | manager, owner |
| `logo`, `favicon` | `{ asset_id: "med_..." }`: an image in this business's media library (another business's image: 400 `asset_not_found`) | manager, owner |
| `social` | `[{ network: instagram\|x\|facebook\|tiktok\|snapchat\|youtube\|linkedin\|whatsapp, url: https }]`, max 10 | manager, owner |
| `legal_name` | `{en, ar}`, max 200 | owner |
| `legal_entity_type` | string, max 80 | owner |
| `cr_number` | letters, digits, hyphens, max 30 | owner |
| `cr_branch` | letters, digits, hyphens, max 10 | owner |
| `registered_address` | `{en, ar}`, max 300 | owner |
| `industry` | as before | owner |

Refusals: a manager changing legal identity or industry: 403 `forbidden`, `details.reason: "owner_only"`; a viewer:
403 `tenant_forbidden`.

There is no field to mark anything verified. Values entered here are always `unverified`.

## Profile (response)

Every field except `industry` is a field view:

```json
{ "value": <value or null>, "status": "verified" | "unverified" | "lapsed" | "missing", "source": "...", "updated_at": "...", "verified_at": "...", "unverified_value": <...> }
```

- `status`: `verified` only from a completed business verification (verified or expiring_soon); `unverified`:
  entered by the business; `lapsed`: verified once, verification no longer current (expired, suspended, revoked);
  `missing`: no value.
- `source`: `business_verification`, `merchant` (a person), `assistant_proposal` (an AI proposal a person approved),
  `website` (the website's own store name, contact, logo, favicon or social links, used while the profile has no value),
  `business_name` (trading name falls back to the business name).
- `unverified_value`: present on a verified legal field when the business entered a different value (it needs
  re-verification; the verified value is what customers see).

```json
{
  "tenant_id": "ten_...", "industry": null,
  "trading_name": { ... }, "legal_name": { ... }, "legal_entity_type": { ... }, "cr_number": { ... }, "cr_branch": { ... },
  "registered_address": { ... },
  "contact": { "phone": { ... }, "whatsapp": { ... }, "email": { ... }, "address": { ... } },
  "opening_hours": { ... }, "logo": { "value": { "asset_id": "med_...", "url": "https://..." }, ... }, "favicon": { ... }, "social": { ... },
  "verification": { "status": "not_started", "verified": false, "verified_at": null },
  "completeness": { "missing": ["legal_name", "cr_number"], "blocks_selling": false },
  "updated_at": "..."
}
```

Legal identity precedence: current verified value, else the business-entered value, else the lapsed verified value.
When verification reaches `verified` (automatic approval, reviewer approval, reinstatement, renewal), Core records the
verified legal name, entity type, CR number and branch on the profile; later edits to the verification details are
not shown as verified until the next approval.

## AI assistants

- `business.profile.get`: any assistant with `platform:read` and a seat in the business.
- `business.profile.update` with public or legal fields: always a proposal (`status: "pending_approval"`,
  nothing changes) because profile values are live on the storefront at once. A manager or owner approves public
  fields; legal identity must be approved by the owner (a manager's approval fails with
  `owner_approval_required`). The approved change is recorded with `source: "assistant_proposal"`, the approval id
  and the approving person. `industry` keeps its earlier rule (owner-level credential, direct).
- Approval presentation: kind `config_change`, summary "Business profile change proposed by an assistant".

## Storefront (`GET /store/sedra/site`, additive)

- `site.business`: the public subset, in every mode (published, preview, unpublished):
  `{ trading_name, legal_name, legal_entity_type, cr_number, cr_branch, registered_address, legal_identity_verified,
  contact: { phone?, whatsapp?, email?, address?, opening_hours? }, logo_url, favicon_url, social }`.
- `site.config` as rendered: the profile's trading name (`branding.store_name`, en/ar), logo, favicon, contact,
  opening hours and social links take precedence over the website's own; the website's values remain the fallback
  (never migrated or erased), and the trading name then falls back to the business name. Presentation (colours,
  fonts, navigation, footer text) stays in the website draft. `{{tokens}}` in texts
  are resolved (see `docs/merchant/legal-templates/README.md`). The stored draft and published configuration are never
  changed, and the draft keeps its tokens for editing.

## Not in this release

Receipts and invoices showing the seller identity, and a VAT number token, are next-release backlog.

## Contact verification (phone and email OTP)

Additive (2026-12-11). Proves the business can be reached at its public phone and email. It is a signal only: it does
not change commercial activation, business verification (`verification`, `status: "verified"`), checkout or any gate,
and it is not part of the public subset (storefront).

Both channels are off by default: `SEDRA_BUSINESS_EMAIL_OTP=1` and `SEDRA_BUSINESS_PHONE_OTP=1` (`details.reason`
`contact_otp_disabled`, 503, while off). The target is always the business's own profile value (`contact.phone`,
`contact.email`); the client never names it. Owners and managers only, people only (no MCP tool, no API client, no
Act as Business: `people_only`, `act_as_not_allowed`).

| Route | Min role | Body | Response |
| --- | --- | --- | --- |
| `GET /businesses/{t}/profile/contact-verification` | viewer | none | the state below plus `tenant_id` |
| `POST /businesses/{t}/profile/contact-verification/{phone\|email}/start` | manager | email: `{ locale? }`; phone: `{ locale?, recaptcha: {token, assessment_token?, version?, client?} }` like `POST /auth/phone/start`, `X-Firebase-AppCheck` header | `{ channel, target_masked, expires_in: 600, resend_after_s: 60, code_length: 6, verification_id? }` (`verification_id` for phone only) |
| `POST /businesses/{t}/profile/contact-verification/{phone\|email}/confirm` | manager | `{ code, verification_id? }` (phone needs the `verification_id`) | `{ channel, verified: true, verified_value, verified_at }` |

State, also returned as `contact_verification` by `GET /businesses/{t}/profile` (`business.profile.get`; existing
fields and `status` values are unchanged):

```
{ phone_verified_at, phone_verified_value, email_verified_at, email_verified_value,   // ISO / value, or null
  phone: { verified, verified_at, verified_value, pending: { expires_at, attempts_remaining } | null, available },
  email: { ...same } }
```

`available` is the channel flag. A channel is verified only while the profile still holds the verified value:
changing `contact.phone` or `contact.email` clears it (a different case or spacing of the same value does not), and
changing back does not revive it.

Rules: a code lives 10 minutes, allows 5 attempts (counted before comparing), and works once. Resend cooldown 60 s;
per business and channel 5 an hour and 10 a day; per number or address across all businesses 3 an hour and 5 a day;
15 wrong codes per business and channel a day. Email codes are HMAC-hashed at rest and compared in constant time; the
code is never logged or audited. Audit actions: `business.contact_otp.start`, `business.contact_otp.confirm`.
Phone SMS goes through the Core phone flow (ADR 0018, purpose merchant): real SMS stays off until the owner activates
it, so until then only configured fictional test numbers work and a real number answers `phone_test_only`. Phone
numbers must be mobile numbers in the supported countries. Email goes through the existing email provider (a
default-off flag; production without a provider answers `email_not_configured`).

Error reasons (`details.reason`): `contact_value_missing`, `already_verified`, `resend_cooldown` and `too_many_codes`
(`retry_after_ms`), `code_invalid` (`attempts_remaining`), `code_expired`, `too_many_attempts`, `invalid_code_format`,
`contact_changed`, `phone_mismatch`, `recaptcha_required`, `invalid_phone`, `not_a_mobile_number`, `phone_test_only`,
`unknown_channel`.
