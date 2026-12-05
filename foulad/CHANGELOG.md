# Sedra changelog

## Unreleased (docs: one production capability registry)

- Docs: `docs/capability-matrix.md` is now the single production capability registry, built from the code on `foulad/main` and the production switches read on 2026-12-03: every capability's production state, its exact gate, credentials, spend, whether it is safe to switch on, the permanent QA and money controls, and the ordered owner actions. `production-readiness.md` and `limitations.md` now point to it; stale statuses corrected in the README, `environment-inventory.md` (customer Google and Apple credentials are set, `SEDRA_CUSTOMER_AUTH_V2=qa`), `living-office-contracts.md`, `mcp-authorization.md`, `living-workforce-engine.md` (workforce is off in production) and `claude-api-product-intelligence-config.md` (`SEDRA_OWNER_ACTOR_IDS` is set). No code change.

## Unreleased (staff-assisted bookings: interim rules, option A, owner decision 2026-12-04)

- Core: staff-assisted bookings are not a workaround for the prohibition of online guest checkout. `bookings.hold` from an API credential, AI connection or device accepts `customer_id` of a customer already linked to the business only (`contact` and `guest`: 403 `staff_only`; missing or unlinked: 409 `customer_identification_required`). Signed-in staff may send `contact` (or the deprecated `guest`, which the shipped Sedra app sends and which keeps working; a phone or an email is required): a verified contact of a customer already linked to the business links the booking, anything else records it as `staff_recorded` with the typed contact and an identical response. No customer and no business-customer link is created.
- `staff_recorded` bookings never take an online payment (409 `staff_recorded_no_online_payment`: no payment collection, payment route, deposit checkout or payment session), are never attached or claimed without the customer's own sign-in and claim proof, and are invisible to storefront and shopper routes. Staff confirm them without online money; offline payment recording stays. `createHold` and `confirmHold` re-check as the last stop. Rescheduling or reassigning keeps a booking's identity.
- Contract (additive; compat suite unchanged): `bookings.hold` gains optional `contact`; the booking view gains `identity`; `bookings.confirm` keeps `{ id, accept_policy }`; the schema refinement "customer_id or guest is required" is replaced by the checks above. MCP `bookings_hold` gains only the optional `contact` property (`mcp-tools-baseline.json`). Existing app builds keep working. Interim until the next Apple build (centralized customer picker and controlled walk-in process), then the contract becomes strict; see `docs/contracts/staff-booking-identification.md`.
- Docs: ADR 0019 offline amendment points 6 and 7, `docs/app-api.md`, `docs/contracts/staff-booking-identification.md`, `docs/contracts/guest-checkout-prohibited.md`. Tests: `staff-booking-identification.unit.spec.ts`, `staff-recorded-shopper-routes.unit.spec.ts`; `tools/e2e/booking-acceptance.mjs` covers each rule.

## Unreleased (QA test numbers under SEDRA_CUSTOMER_AUTH_V2=1, production blocker)

- Core: under mode `1` (production) the QA context is now set by the middleware too, and the App Check exemption for a fictional test number holds in modes `qa` and `1`, only when: shopper purpose, the exact fictional pattern AND a configured test number, and a QA context (a flagged test business's publishable key, or a signed, unexpired QA link). A real number is never exempt; a token that is sent is still verified; rate limits still apply on the exempt path.
- Containment on the identity: a test-number-only customer cannot be handed off to, linked to, check out at, pay at or book at a real business (`startHandoff`, `exchangeHandoff`, `POST /store/foulad/customers/link` now check `assertQaCustomerAllowed`), and cannot claim or merge into a real customer's central account (`claimEarlierAccount`). The admin phone status adds `qa_exemption` and each use logs one line under `1`. The US stays out of the offered countries. ADR 0018 (exception) and ADR 0019 point 7 record the exception and its removal condition. No contract change beyond the additive `qa_exemption` field.

## Unreleased (guest checkout is prohibited, owner decision 2026-12-04)

- Core, behind `SEDRA_CUSTOMER_AUTH_V2` (`1`, and `qa` for flagged test businesses; flag off is unchanged and is the ADR 0016 rollback): guest checkout is prohibited platform-wide. `resolveCheckoutPolicy` always requires sign-in and ignores a stored `guest_checkout` (additive fields `policy`, `guest_checkout_prohibited`, `stored_guest_setting_ignored`; `source` is `platform`). Enforced on payment sessions, `POST /store/carts/:id/complete`, the `completeCartWorkflow` validate hook, marketplace carts and online bookings (hold, confirm, payment, reschedule, free bookings included).
- `checkout.settings.set { guest_checkout: true }` is refused with `guest_checkout_prohibited` (403) in every mode, also for AI connections; `guest_checkout` is now optional in the input (additive). `checkout.settings.get` reports `guest_checkout: false` and `policy: "sign_in_required"` under v2. The reason `guest_checkout_not_available` stays retired. The public tenant `checkout` object also exposes `policy` and `guest_checkout_prohibited`.
- `orders.create` (offline path): new optional `contact` (`name`, `email`, `phone`); `guest` stays as a deprecated alias. A phone or email is required, only authenticated staff may use it (`staff_only`, `staff_identification_required`), linked to a customer only by a verified contact of a customer this business already has, otherwise `staff_recorded` (identical response; no business-customer link is created, so a manual order cannot reveal or attach a Sedra customer). The response adds `identity` and `customer_linked`.
- Customer sign-in under v2: a non-authoritative email over an existing account creates a new identity (placeholder email) with `claim_available`, and `POST /sedra/customer/auth/complete` returns `claim_available`; the hub sends the person to `/account/earlier` (en/ar message, way back to the cart kept).
- Storefront: `GET /checkout/guest`, the `fos_guest` cookie, the guest branch of the checkout gate and the guest link are removed; the cart survives sign-in and the SSO retry.
- Mobile OTP (owner correction 2026-12-04): all six GCC countries from launch, flag off or on; Bahrain stays the default; prices and the 25/500 caps are unchanged. US condition: the settings save refuses the US and every +1 (NANP) country (`phone_country_not_allowed`), and parsing ignores stored ones; the fictional 555-01XX QA path is unchanged.
- Docs: ADR 0019 point 2 and 4 amended, offline and POS amendment added; ADR 0016 guest points marked superseded.

## Unreleased (one Sedra theme for every new website, ADR 0020)

- Core, owner decision 2026-12-03 ([ADR 0020](docs/adr/0020-single-sedra-theme.md), supersedes the multi-theme Theme Store direction): the Sedra theme is the single theme for new websites. A website may select `sedra` or keep the theme it already has; any other theme is refused with `409 conflict`, `details.reason: "theme_retired"` in `website.update_draft` / `POST website/draft` (`theme_id`), `website.preview_link` (`theme_id`), `website.apply_template` (`theme_id`, including `mode: "switch"`); `website.validate_draft` reports an issue with code `theme_retired` at `/theme_id`. A stale preview token that names a retired theme previews the draft instead. Nothing changes published websites; websites on another theme keep editing, previewing, scheduling and publishing on it, and rollback or restore of their own versions is not blocked.
- Additive: every theme in `website.themes.list` and `website.themes.get` gains `selectable` (Sedra and the website's current theme) and `retired` (every theme other than Sedra). No theme is removed from the list. MCP and capability descriptions now tell assistants that new websites use the Sedra theme. Docs now point to the ADR instead of restating the policy.

## Unreleased (Website Studio: contract additions requested by Apple)

- Core, additive: `website.themes.list` / `website.themes.get` carry `studio: true|false` (the theme renders `data-sedra-id` / `data-sedra-path`; today `sedra`). `website.schema` part `studio` adds `addressing.studio_themes`, `sections.fields` (per section type: field `type`, `localized`, `optional`, enum `values`, derived from the live schemas) and `profile_owned.paths` (from the lists behind `profile_owned_key`). The contract now names `website.generation_schema` as the source of `allowed_sections`, states that the appearance key is `branding.appearance` (no `color_scheme`), and gives the `warnings` shapes of `apply_template` (strings) and `update_draft` (objects). No existing field changes.

## Unreleased (guest checkout audit for the platform admin)

- Core (owner G1, 2026-12-03): `GET /sedra/app/admin/checkout/guest-audit` (super admin) and the platform-only capability
  `platform.guest_checkout_audit` (Sedra app channel only, never AI connections; ADR 0015). Read-only. Lists the production
  businesses that explicitly allow guest checkout (`settings.checkout.guest_checkout = true`; they keep it under customer
  authentication v2), with `checked` (production businesses; QA and test businesses excluded), `count`,
  `sign_in_required_explicitly`, `platform_default`, `customer_auth_v2` and `generated_at`. Each item: `id`, `handle`,
  `name`, `status` (the business status). `truncated` is true when there are more businesses than one read covers.
- Web admin (api.sedra.one/app, Sedra page): a **Guest checkout** tab shows the same report from
  `GET /admin/foulad/checkout/guest-audit` (admin user session, platform administrators only, server-checked; same
  function as the app endpoint). Merchants, API clients and AI connections are refused.

## Unreleased (storefront: official Google and Apple buttons and the checkout sign-in page)

- Storefront, customer authentication v2 (owner, 2026-12-03). **One sign-in component everywhere.** The store's `/account/login`, the central `sedra.one/account/signin` (and the alternates under its mobile number page) and the new checkout sign-in page all render the same `SignInPanel`: the mobile number first (only when Core reports it operational), then Google, then Apple. The "Sedra account" button and any password entry are gone from this experience; a small line, "Had an account with an email and password? Recover it", leads to the guarded `sedra.one/account/earlier` page where an earlier account is connected after signing in with a new method.
- **Official buttons.** Google appears with Google's own web branding (the four-colour "G", white on light and #131314 on dark, Roboto) and Apple as the Sign in with Apple button (black on light, white on dark). They are drawn inline: no image, font or script is loaded. They also replace the old text-glyph buttons on the earlier (flag off) login page; its other entries and behaviour are unchanged. English and Arabic (right-to-left, logos never mirrored), mobile and desktop, light, dark and system appearance.
- **Checkout sign-in page.** A signed-out shopper who selects checkout now sees a dedicated sign-in page before being asked for any customer, delivery or payment detail, with every method Core reports operational. **Continue as guest** appears only when the merchant explicitly permits guest checkout (it opens `/checkout/guest`, which sets a one-hour cookie that only chooses the screen; Core still enforces the policy at completion). After signing in the shopper returns to checkout with the cart kept and saved details and addresses prefilled; a signed-in shopper goes straight to checkout. The earlier inline sign-in block above the details form is removed. With customer authentication v2 off, checkout is unchanged.

## Unreleased (storefront: the sign-in restart stops when the browser keeps no store cookies)

- Storefront (Mac Guardian S1 on #205): the one automatic restart from `/account/sso` goes to `/account/via/sedra?retry=1`;
  if the restart marker did not come back (the browser keeps the central session but not the store's cookies), the store
  shows the sign-in page at once instead of redirecting until the browser's limit.

## Unreleased (phone verification: never offered to an app build that cannot do it)

- Core, `GET /sedra/app/me/phone`: `providers` is `[]` for a request without `X-Sedra-Client`, or from iOS before Build 18
  (`X-Sedra-App-Build`, app-client.ts). Sedra iOS Builds 15 to 17 enable a Send Code button that cannot work whenever the
  list is non-empty, so turning on phone verification (`SEDRA_PHONE_VERIFICATION=1`) no longer shows them a dead option.
  Build 18 sends `X-Sedra-Client: ios` and `X-Sedra-App-Build: 18`. The headers only hide options; `required` and the
  `verify_phone` routing are unchanged. Additive: `recaptcha.ios_site_key` in the phone `config` endpoints
  (`SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`, null when unset), so the app does not compile the key in.

## Unreleased (customer tokens: one clock reading)

- Core: `mintCustomerToken` reads the clock once and uses it for `iat`, `auth_time` (on a fresh sign-in) and the session lifetime. Before, `auth_time` and `iat` came from two readings and differed by a second when a second boundary fell between them, which made the D15 unit test fail intermittently in CI. New regression test forces that boundary. No contract change.

## Unreleased (storefront: the Sedra sign-in standard at checkout)

- Storefront, customer authentication v2 (owner, 2026-12-03: mobile number with a one-time code, Google and Apple on every storefront, marketplace, custom domain and theme): a shopper who is not signed in now sees **Continue with mobile number**, **Continue with Google** and **Continue with Apple** directly at checkout (only the methods Core reports live for the cart), each returning to the same checkout. The guest form follows under "or check out as a guest" only when the cart's checkout policy allows guests; otherwise nothing else is offered. Signed-in customers see no sign-in choices. One implementation for every theme. Regression: `test/signin-standard.test.mjs` (checkout EN and AR, guest allowed or not, live methods only, signed in, store sign-in entry points, every theme manifest). With v2 off, nothing changes.

## Unreleased (storefront: Google or Apple sign-in that comes back in another browser)

- Storefront (owner report 2026-12-03: Google sign-in on an iPhone did not sign in to Foulad Store). Production logs showed the central sign-in succeeded (Google callback 303, `auth/complete` 200, `auth/handoff` 200). The store exchange then failed with 401: the browser that returned to `/<address>/account/sso` did not hold the PKCE verifier cookie (`fos_pkce`), and the request was sent with an empty `code_verifier`. This happens when Google or Apple hands the shopper to another browser (an in-app browser opening Safari) or when the cookie is replaced. `/account/sso` now handles a missing verifier, `code_mismatch` or `invalid_code` by restarting the store sign-in once from the browser that came back. That browser already holds the central session, so the restart completes without asking again. PKCE stays enforced. A second failure, or a signed-out session (`session_revoked`), shows the sign-in page as before. The failure reason is logged (`store_sso_failed`, no personal data). No empty verifier is sent to Core.

## Unreleased (customer authentication v2: guest checkout follows the merchant's policy, owner decision 2026-12-03)

- Core, customer authentication v2 (`SEDRA_CUSTOMER_AUTH_V2=1|qa`; flag off is unchanged): guest checkout is available according to the merchant's configured checkout policy. The platform default under v2 stays sign-in required; a business that explicitly sets `guest_checkout: true` allows guests and that choice wins. `checkout.settings.set { guest_checkout: true }` is now accepted (no more `guest_checkout_not_available`, kept as a retired reason text); the checkout policy (`guest_checkout`, `sign_in_required`, `source` now `business` or `platform_default` instead of `platform_policy`, `platform_default`) and the cart completion and payment-session guards follow it, a marketplace cart follows its strictest business. Unchanged: email codes and email/password stay closed for customers under v2, `sign_in_unavailable` when sign-in is required with no live method, `qa` isolation, device vending exemption, tenant isolation and audit. Docs and capability descriptions updated.

## Unreleased (website.status: report the published theme)

- Core, `website.status` (owner-reported: the selected theme looked live while customers still saw the previous one): `theme_id` is the draft's selected theme, which goes live only when the draft is published. Additive: `draft_theme_id` (same value), `published_theme_id` (the theme of the live published version, which is what customers see) and `theme_change_unpublished` (true when they differ). A theme switch now also counts as an unpublished change in `draft_has_unpublished_changes`. The storefront renderer is unchanged: it already renders the published version's theme.

## Unreleased (storefront: VAT shown, said and charged consistently)

- Storefront (owner report 2026-12-03: a Foulad Store checkout showed VAT BHD 0.180 next to "No VAT is charged"): a cart that carries VAT for a business Core reports as not VAT registered and not charging VAT (not a marketplace) has tax lines from before its current VAT status. The cart and checkout pages now have Core recalculate them (`POST /store/carts/:id/taxes`, which also updates the payment amount) before showing the totals, and placing the order recalculates first and returns the shopper to review the new total ("You have not been charged"). "No VAT is charged" is never shown next to a VAT line. No Core change.

## Unreleased (production acceptance: QA customer secrets, unattended runs)

- CI, `foulad-production-acceptance`: passes the optional `production-qa` secrets `QA_PHONE_NUMBER`, `QA_PHONE_CODE` (and `_2`) to the suites, masked and redacted like the others, and, while they are missing, holds the six suites that sign in a QA customer (onboarding-prod, address, core, customer-accounts, booking, offline-payments), reported as HELD, never PASS (owner decision 2026-12-03); the header now records that runs need no manual approval (owner decision 2026-12-03). No backend change.

## Unreleased (admin dashboard: Workforce tab for the default skills)

- Admin dashboard, Sedra page: a new **Workforce** tab lets a platform administrator pick businesses, **Preview** the workforce default skills (writes nothing), then **Apply** after a confirmation, with a per-skill result table. Backed by `GET/POST /admin/foulad/workforce/defaults` (Medusa admin session, platform administrators only, named businesses only, no `all`), which call the same `applyWorkforceDefaultsTo` as `POST /sedra/app/admin/workforce/defaults`: idempotent, never overwrites a stored setting, sensitive skills stay off, audited as `workforce.defaults.apply`. No schema change.

## Unreleased (reports.inventory: per-variant counts)

- Core, `reports.inventory` (Build 16 data defect, owner-reported; one definition for Build 17): `out_of_stock` now uses the business overview's definition, shared in `catalog-extras.stockAttention`: per variant of a published product that tracks inventory, available quantity summed across the business's own locations, out = 0, low = 1 to 5. Before, it counted variant-location rows, so a second empty location doubled the count. Additive: `summary` (`basis: "variant"`, `variants_counted`, `out_of_stock`, `low_stock`, `low_stock_threshold`) equals the overview's attention counts, and `low_stock_variants` lists one entry per variant at or below the requested threshold, with summed quantities and its per-location rows in `locations`. `low_stock` (per-location rows, used by the stock-watch skill), `variants_tracked` and the totals are unchanged. The business overview now calls the same function, and the admin overview's low-stock figure uses the per-variant list.

## Unreleased (identity and native AI control follow-ups from #190 and #193 reviews; merges after #190, #189 and #193)

- Core, customer sessions (C1, additive): `assertCustomerTokenCurrent` now refuses a customer token that carries no `auth_identity_id` (401 `unauthenticated`, `details.reason: customer_identity_missing`, same envelope as `session_revoked`). Nothing issues such tokens today; a token without an identity could never be revoked, so it is no longer accepted.
- Core, native AI control (E1, additive): setting a first price for a model that has no default price (`model_prices`) is owner-only (`owner_only`, `fields: ["model_prices"]`); an unpriced model is otherwise only blocked by the missing price. Other owner-only rules are unchanged.
- CI: a comment in `foulad-production-acceptance.yml` records that the 40-hex sha check must stay immediately after the ref `case`.

## Unreleased (Living Workforce default skill configuration, owner decision 2026-12-03; additive, no skill changes)

- Core: one versioned, code-defined default configuration of the Living Workforce (`workforce/defaults.ts`, version 1): all seven implemented skills are classified safe (internal, deterministic, notifying only the business's own managers and owners; no money, no customer contact, no AI spend) and start on; sensitive skills can never be on by default (none exist today); an unclassified skill is never switched on.
- Core: new businesses get the defaults when they are created (`provisionTenant`, flag `SEDRA_LIVING_WORKFORCE`); no per-business owner action. The engine still reads stored settings only (defaults are stored as rows with source `default v1`), so a manager's choice is an ordinary row and is never overwritten.
- Core, additive: platform-admin `POST /sedra/app/admin/workforce/defaults` `{ mode: preview|apply, handles | all }` (and `GET`) applies the defaults to existing businesses: exact handles (Foulad Store first), idempotent, only missing settings are created, audited per change and per call. Nothing is applied by deploy or migration.
- Behaviour to note: businesses that receive the defaults start receiving the skills' manager and owner notifications (stock, preparation, unpaid orders, approvals, daily briefing, large orders, product content), capped at 40 a day per business. Managers can switch any skill off.
- Tests: unit and real-Postgres integration (defaults resolve, manager choices preserved, sensitive never auto-on, isolation incl. vendor seats, idempotent admin action). `living-workforce.spec.ts` now clears the stored defaults after provisioning so it keeps testing the engine from nothing configured. Docs: `docs/living-workforce-engine.md`.

## Unreleased (D18 controlled live payment safeguards; Core, not switched on)

- Core: live payments can now be allowed per business and per transaction, with nothing enabled by default. Live account create/enable and live payment sessions need `SEDRA_LIVE_PAYMENTS_ENABLED=1` AND the business TENANT ID (not the handle) in the new `SEDRA_LIVE_PAYMENTS_BUSINESSES` (empty = none); otherwise the existing refusal `live_payments_not_authorized` stays. New `SEDRA_LIVE_PAYMENT_MAX` (decimal string, BHD major units; live charges in any other currency are refused with `live_currency_not_supported`) caps each live charge before the gateway is called: `live_amount_over_cap`, and `live_cap_not_configured` (fail closed) when unset or invalid. Each live session creation writes an audit row `payments.live_session.create`. New super-admin `POST /sedra/app/admin/payments/accounts/:id/enable` (body `{ confirmed: true, reason }`; verified live account, allowlist and cap required; idempotent; audit `payments.live_account.enable`) and `.../disable` (never blocked); the merchant enable route refuses live accounts (`live_enable_admin_only`). New `GET /sedra/app/businesses/{t}/payment-providers`, and `GET /sedra/app/payment-providers` (optional `?tenant=`, members only) list `live` in `modes` only for an allowlisted business; with no business it lists `live` when the switch is on and the caller is a member of at least one allowlisted business (a UI hint; enforcement stays per business). Sandbox and test businesses are unchanged (test businesses are never live). Additive error reasons only. Procedure for the controlled BHD 0.100 to 1.000 test on Foulad Store: `docs/payments.md`. Not deployed; all variables stay unset.

## Unreleased (native AI control follow-ups: owner-only price cuts and resume, targeted re-check write; stacks on #189)

- Core, control follow-ups (stacks on #189; additive): (D1) lowering any `model_prices` entry and `resume: true` are owner-only (`owner_only`, `fields`); raising a price and suspending stay open to any platform admin. (D2) the automatic Core re-check writes one statement per business (`jsonb_set` on that business's `core_checks`, only while its record exists), so it can never overwrite an approval or deactivation saved after its read. (D3) the owner's approval re-runs the Core checks when the latest automatic re-check failed, even with an old `passed_at`.

## Unreleased (native AI: Claude network client, model routing, allow-list of businesses; off until configured)

- Core: the Claude provider has a real client (`fetch` to the Messages API, key read from `ANTHROPIC_API_KEY` at call time, `anthropic-version` header, timeout and abort, one attempt, no retry, no SDK dependency), wired into the production provider. It still makes no call unless the existing gates are open (key present, production runtime or the owner's one-off flag, `SEDRA_NATIVE_AI=enabled`, runtime switch, allow-list, activation, verified credits, ceilings). Logs carry request id, model, usage and stop reason only. API error answers settle as failed runs with zero usage; timeouts keep charging the whole reservation.
- Core, model strategy (owner, 2026-12-03): route `default` is `claude-sonnet-5-5` (was Opus), new `lightweight` is `claude-haiku-5-5`, new `complex` is `claude-opus-5-5`; `cheaper` and `cheapest` keep working. Assignments use `default`, and `complex` for kind `review`; the workforce briefing uses `lightweight` with an 800-token cap (thinking headroom). Prices corrected: cache reads $0.20 (Opus) and $0.10 (Sonnet) per million tokens. Truncated answers (`max_tokens`) are failed runs, not completed work; structured-output schemas get `additionalProperties: false`; tool names with underscores map back correctly.
- Core, additive, admin (`POST /sedra/app/admin/native-ai/control`): `allowed_tenant_handles` (up to 10 handles; each must exist and be active, `unknown_handle` / `tenant_not_active` otherwise) replaces the single-test-business rule; `allowed_tenant_handle` still works. The control view adds `max_allowed_tenants` and `allowed_tenant_ceilings`. The `is_test_business` admission gate is removed (`not_test_business` is no longer returned) and the activation check now verifies the business is active; a suspended business is denied at run time. Test-business runs stay separate in the usage breakdowns. Defaults unchanged: everything stays off until the owner configures it.
- Core, Living Office activation (owner decision 2026-12-03): a platform release gate replaces "activation is cleared by every deploy". The business-independent Core checks are re-run automatically for each build (Living Office job every tick, and lazily on the first request after a deploy) and recorded with the build's SHA in their own control row (`office_build_gate`, `office_gate_open` in the control view); no record, a failed record or an unknown SHA serves nobody. A business's activation (Core checks, Sedra-Apple minimum build, owner approval) is persistent: it survives deploys and ends only by explicit deactivation or while the build gate fails; `stale_core_checks` is no longer returned, and re-running the Core checks keeps the later steps. Existing complete records stay active. The Living Office no longer requires a test business (any active business with an activation record is served; a suspended business is not). Paid AI stays separate: activating the office never allows AI spend (AI allow-list, verified credits and ceilings still apply). No schema change.
- Core, `ai.routing_policy` (owner follow-up 2026-12-03, additive, response shape unchanged): the test-business-only limit on cloud routing is lifted. A real or test business routes to cloud only when it is on the AI allow-list, has verified credits and ceilings, its office is served and it is not suspended (plus the environment switch, `reason: disabled_by_environment` when unset), the person asked for it and the trigger is not a schedule. Off the list it stays deterministic (`reason: not_allowed`). Arabic: templates unless cloud-eligible and requested.
- Core, native AI default ceilings (owner decision 2026-12-03, additive): `DEFAULT_CONTROL` ships platform ceiling 100000 ($10 per period), per-business 30000, per-run 5000 and approval threshold 2500 (previously business 50000, run 10000, platform none), so ceilings exist before an admin sets them. `period_credit_usd_e4` stays null (credits unverified) and spending stays off (`enabled` false, `SEDRA_NATIVE_AI` unset). `GET admin/native-ai/control` gains `defaults`; every field is still updatable through `POST admin/native-ai/control` with the same bounds, no deploy.
- Core, review follow-ups on #189 (additive): (N1) Living Office activation is one owner approval per business plus Sedra-Apple's one-time build confirmation: `POST admin/native-ai/control { apple_confirmed_build }` (control-level, at least `SEDRA_APPLE_MIN_BUILD`, default 11), then the owner's `activation: { tenant_id, owner_approve }` runs the Core checks itself; the job re-runs them for pending and active records (at most hourly) and stores the result on the record without bumping the control version; the control view gains `apple_confirmation`, `apple_min_build`, `apple_confirmed`. (N2) the build gate is stored per SHA (newest five), the job no longer forces a re-check once a passing record exists (admin `recheck_build_gate: true`), and a transient failure closes an open gate only after three in a row (a definite failure closes at once). (N3) `estimateTokens` counts every non-ASCII character as a token; Haiku usage above 100K prompt tokens (input plus cache reads and writes) is charged at Sonnet's prices. (N4) owner-only: enabling AI, adding allow-listed businesses, setting or raising credits, raising any ceiling (`owner_only`, with `fields`); disabling, removing businesses and lowering stay open to any platform admin. (N5) `metadata.user_id` sent to Claude is a keyed hash of the business id (HMAC with `SEDRA_SECRETS_KEY`, else a prefixed sha256).
- Docs: `docs/claude-api-product-intelligence-config.md` (model strategy, activation steps), `docs/native-ai-execution.md`, `docs/living-office-contracts.md`.

## Unreleased (R3 security: server-side customer sign-out; Core and storefront, additive, no migration)

- Core, additive: `POST /sedra/customer/account/sessions/revoke` (alias `/foulad/customer/account/sessions/revoke`) ends all of the signed-in customer's sessions on the server by raising the customer's "sessions valid after" marker (`app_metadata.sedra_tokens_valid_after` on their auth identities, the marker support recovery already used; no data-model change). A token whose sign-in time (`auth_time`, else `iat`) is not after the marker is refused 401 `details.reason: "session_revoked"` (standard envelope, en/ar `user_message`), so copied tokens die with the sign-out. Contract: `docs/customers.md`, "Sign-out ends the session on the server".
- Core: the check is now central (`storeCustomerTokenGuard` on every `/store/*` and `/sedra|foulad/customer/*` request carrying a customer bearer token, instead of only the customer account routes and `/store/customers/me*`), and also covers token refresh and the store handoff exchange (a code issued before the sign-out is refused). Sign-in routes are never blocked by a stale token. Revocation is per customer: signing out anywhere ends that customer's sessions everywhere, custom-domain stores included; other customers are unaffected.
- Storefront: every sign-out (hub, store at `sedra.one/<address>`, store on its own domain) first calls the revoke endpoint with the current token (best effort, 4 s at most; on failure the cookies are cleared anyway and a `storefront.sign_out_revoke_failed` line with the status only is logged), then clears its cookies as before; the `sedra_so` marker and `fos_lo` behave as before. A store that receives 401 to a call carrying the customer token (`session_revoked` or any other) drops `fos_ct` and `fos_cart`, shows the visitor as signed out and sends account pages to sign-in, so a store on a custom domain ends a revoked session on its next authenticated call. Public sign-in reads and starts no longer send an old session token.
- Core, review fixes: (1) `/auth/token/refresh` checks EVERY customer token against the marker before Medusa's stock refresh, with or without `auth_time` (the stock refresh issues a new `iat`, so an unchecked revoked token could refresh itself past the marker; this also restores support-recovery revocation for such tokens). (2) Customers have no cookie sessions: `POST /auth/session` refuses customer tokens (401 `customer_session_unsupported`) and the guard refuses a customer cookie session; nothing of ours used them (storefronts, hub and apps send bearer tokens). (3) The revoke is one atomic SQL update (`jsonb_set` + `greatest`). Storefront: a plain 401 (expiry, unknown token) drops the token but keeps the cart cookie; only `session_revoked` clears the cart too.
- Behaviour change to note: signing out on one device now signs the customer out on all of their devices (owner decision 2026-12-03). Not changed: QA isolation, sign-in flows, App Check, SMS, payments.

## Unreleased (Build 16 Core follow-ups: notification summary scope, Arabic digits)

- Core, additive: `GET /sedra/app/notifications/summary` (and `/foulad`) accepts an optional `tenant_id` (`ten_...` or `account`) and scopes the counts to that business, for the caller's own items only; an unknown or foreign id gives empty totals (the list's empty page); without it, unchanged. `docs/app-api.md` now states the stable list and summary contract. Not yet deployed.
- Core, Arabic customer text: money in Core-generated Arabic text (the D15 checkout total-changed 409 message and its `changes[]`, the generated website's "Delivery from" claim) uses Western digits by default and Arabic-Indic digits only when the business's `settings.numerals` is `arab`; BHD keeps 3 decimals and an ASCII ".". Previously always Arabic-Indic.

## Unreleased (native AI control follow-ups: owner-only price cuts and resume, targeted re-check write; stacks on #189)

- Core, control follow-ups (stacks on #189; additive): (D1) lowering any `model_prices` entry and `resume: true` are owner-only (`owner_only`, `fields`); raising a price and suspending stay open to any platform admin. (D2) the automatic Core re-check writes one statement per business (`jsonb_set` on that business's `core_checks`, only while its record exists), so it can never overwrite an approval or deactivation saved after its read. (D3) the owner's approval re-runs the Core checks when the latest automatic re-check failed, even with an old `passed_at`.

## Unreleased (native AI: Claude network client, model routing, allow-list of businesses; off until configured)

- Core: the Claude provider has a real client (`fetch` to the Messages API, key read from `ANTHROPIC_API_KEY` at call time, `anthropic-version` header, timeout and abort, one attempt, no retry, no SDK dependency), wired into the production provider. It still makes no call unless the existing gates are open (key present, production runtime or the owner's one-off flag, `SEDRA_NATIVE_AI=enabled`, runtime switch, allow-list, activation, verified credits, ceilings). Logs carry request id, model, usage and stop reason only. API error answers settle as failed runs with zero usage; timeouts keep charging the whole reservation.
- Core, model strategy (owner, 2026-12-03): route `default` is `claude-sonnet-5-5` (was Opus), new `lightweight` is `claude-haiku-5-5`, new `complex` is `claude-opus-5-5`; `cheaper` and `cheapest` keep working. Assignments use `default`, and `complex` for kind `review`; the workforce briefing uses `lightweight` with an 800-token cap (thinking headroom). Prices corrected: cache reads $0.20 (Opus) and $0.10 (Sonnet) per million tokens. Truncated answers (`max_tokens`) are failed runs, not completed work; structured-output schemas get `additionalProperties: false`; tool names with underscores map back correctly.
- Core, additive, admin (`POST /sedra/app/admin/native-ai/control`): `allowed_tenant_handles` (up to 10 handles; each must exist and be active, `unknown_handle` / `tenant_not_active` otherwise) replaces the single-test-business rule; `allowed_tenant_handle` still works. The control view adds `max_allowed_tenants` and `allowed_tenant_ceilings`. The `is_test_business` admission gate is removed (`not_test_business` is no longer returned) and the activation check now verifies the business is active; a suspended business is denied at run time. Test-business runs stay separate in the usage breakdowns. Defaults unchanged: everything stays off until the owner configures it.
- Core, Living Office activation (owner decision 2026-12-03): a platform release gate replaces "activation is cleared by every deploy". The business-independent Core checks are re-run automatically for each build (Living Office job every tick, and lazily on the first request after a deploy) and recorded with the build's SHA in their own control row (`office_build_gate`, `office_gate_open` in the control view); no record, a failed record or an unknown SHA serves nobody. A business's activation (Core checks, Sedra-Apple minimum build, owner approval) is persistent: it survives deploys and ends only by explicit deactivation or while the build gate fails; `stale_core_checks` is no longer returned, and re-running the Core checks keeps the later steps. Existing complete records stay active. The Living Office no longer requires a test business (any active business with an activation record is served; a suspended business is not). Paid AI stays separate: activating the office never allows AI spend (AI allow-list, verified credits and ceilings still apply). No schema change.
- Core, `ai.routing_policy` (owner follow-up 2026-12-03, additive, response shape unchanged): the test-business-only limit on cloud routing is lifted. A real or test business routes to cloud only when it is on the AI allow-list, has verified credits and ceilings, its office is served and it is not suspended (plus the environment switch, `reason: disabled_by_environment` when unset), the person asked for it and the trigger is not a schedule. Off the list it stays deterministic (`reason: not_allowed`). Arabic: templates unless cloud-eligible and requested.
- Core, native AI default ceilings (owner decision 2026-12-03, additive): `DEFAULT_CONTROL` ships platform ceiling 100000 ($10 per period), per-business 30000, per-run 5000 and approval threshold 2500 (previously business 50000, run 10000, platform none), so ceilings exist before an admin sets them. `period_credit_usd_e4` stays null (credits unverified) and spending stays off (`enabled` false, `SEDRA_NATIVE_AI` unset). `GET admin/native-ai/control` gains `defaults`; every field is still updatable through `POST admin/native-ai/control` with the same bounds, no deploy.
- Core, review follow-ups on #189 (additive): (N1) Living Office activation is one owner approval per business plus Sedra-Apple's one-time build confirmation: `POST admin/native-ai/control { apple_confirmed_build }` (control-level, at least `SEDRA_APPLE_MIN_BUILD`, default 11), then the owner's `activation: { tenant_id, owner_approve }` runs the Core checks itself; the job re-runs them for pending and active records (at most hourly) and stores the result on the record without bumping the control version; the control view gains `apple_confirmation`, `apple_min_build`, `apple_confirmed`. (N2) the build gate is stored per SHA (newest five), the job no longer forces a re-check once a passing record exists (admin `recheck_build_gate: true`), and a transient failure closes an open gate only after three in a row (a definite failure closes at once). (N3) `estimateTokens` counts every non-ASCII character as a token; Haiku usage above 100K prompt tokens (input plus cache reads and writes) is charged at Sonnet's prices. (N4) owner-only: enabling AI, adding allow-listed businesses, setting or raising credits, raising any ceiling (`owner_only`, with `fields`); disabling, removing businesses and lowering stay open to any platform admin. (N5) `metadata.user_id` sent to Claude is a keyed hash of the business id (HMAC with `SEDRA_SECRETS_KEY`, else a prefixed sha256).
- Docs: `docs/claude-api-product-intelligence-config.md` (model strategy, activation steps), `docs/native-ai-execution.md`, `docs/living-office-contracts.md`.

## Unreleased (currency precision for every money input; Core and storefront, additive)

- Core: one currency-precision table (`CURRENCY_DECIMALS` / `currencyDecimals` in `money-precision.ts`, ISO 4217 minor units: BHD, KWD, OMR, JOD, TND, LYD, IQD 3; JPY, KRW and the other zero-decimal currencies 0; SAR, AED, QAR, USD and the rest 2) now feeds validation and display formatting. Payment gateway amount formatting and signed provider strings are unchanged (they keep their own provider-specific rule). Newly written amounts are checked against the business currency in `catalog.products.create`, `catalog.variants.create/update`, `catalog.prices.bulk_update`, `delivery.options.create/update`, `bookings.services.upsert` (price, fixed deposit, fixed cancellation fee; currency is optional on update and defaults to bhd only on create, and an update never overwrites the stored currency), `orders.refund`, `promotions.create` (fixed discounts), offline payments (including the dry run) and expenses. Error is the existing `invalid_input` with `details.reason: "too_many_decimals"` (plus `decimals`, `currency_code`, `field`). On update only a CHANGED value is checked: a value equal to the stored one passes, and stored and historical amounts are never rounded or rewritten.
- Core: JPY and KRW now format with 0 decimals (they were 2); new-order notifications, the dashboard average order value and website delivery claims use the currency's precision instead of a hard-coded 3 or a three-currency list. Report, payout, commission, sales and KPI aggregates keep their previous rounding.
- Core, additive (Apple): `tenant.config.get` and `tenants.list` entries gain `currency_decimals` (decimals of the business currency); `tenant.config.get` gains `currency_precision: { default_decimals, decimals }` (the table).
- Core: read-only, platform-wide audit `npx medusa exec ./src/scripts/audit-amount-precision.ts` (run by an operator) counts stored Sedra amounts that exceed their currency precision, per table and column, without changing anything; Medusa order, cart and payment tables are not covered.
- Storefront: prices are formatted with the same table (`src/currency-precision.ts`, a copy kept in sync with Core by `test/unit/currency-precision-sync.test.mjs`).

## Unreleased (calendar.upcoming event_id; Core, additive contract)

- Core, additive: each `calendar.upcoming` item (`GET calendar/upcoming`) gains `event_id`: the business's own event row id (what `calendar.events.create` returns and `calendar.events.delete` accepts as `{ id }`) when `source` is `merchant`, otherwise `null` (Sedra events and the business anniversary). No existing field changes.

## Unreleased (specialist identity alignment, owner decision 2026-12-02; additive)

- Core: permanent default AI Workforce identities (keys unchanged): manager Khalid "Business Operations Manager" / «مدير العمليات», sales Sara, finance Zain, inventory Ali "Operations & Inventory" / «العمليات والمخزون», support Maryam, marketing Noor. Only those two role titles changed; names, keys, looks and stored per-business personalisation are untouched (no migration).
- Core, additive: `availability` on each specialist identity (`office.personalisation.get`, `office.feed`, `workforce.specialists.status`): `{ reachable: "24/7", visual_presence: "business_hours" | "always" }`; only `manager` follows business hours for visual presence. Docs: stale Noor/Maryam statement in the Intelligent Commerce Engine spec corrected.

## Unreleased (storefront: account and QA form posts no longer refused as cross-site)

- Storefront: account hub pages and QA-link responses now send `Referrer-Policy: same-origin` instead of `no-referrer`. With `no-referrer`, spec-following browsers (Safari on iPhone) send `Origin: null` on same-origin form POSTs, and the CSRF check refused them ("Cross-site request blocked"): sending a phone sign-in code, verifying it, and other account forms. The CSRF check is unchanged and still refuses `Origin: null`; the QA link still never leaves sedra.one in a Referer.

## Unreleased (QA offer of Apple and Google sign-in; Core and storefront, additive, inert outside qa mode)

- Core: with `SEDRA_CUSTOMER_AUTH_V2=qa`, `GET /sedra/customer/auth/providers` offers `apple` and `google` (and adds `qa_test_only_providers: true`) in a QA context while the provider is `test_only`; the web redirect marks its server-side OAuth state as QA, so the callback signs in a QA identity (test businesses only, like a test number) held in its own provider namespace (`sedra_qa_google` / `sedra_qa_apple`), so the real Google/Apple identity is never bound or marked and a later real sign-in gets a separate account; one audit row per QA sign-in; the central account's `/signin/via/:p` starts the flow with the QA link. Real stores, production switches and every other mode are unchanged.

## Unreleased (storefront refinement: appearance and logo, navigation, inventory visibility, footer, passwordless sign-in UI; additive Core settings)

- Core, additive and optional (absent = previous behaviour): `branding.appearance` (`light` | `dark` | `system`), `branding.logo_dark` (https media URL) and top-level `catalog.unavailable_products` (`hide` | `end` | `show`). They flow through the existing draft, preview, publish, diff and rollback path; no existing merchant configuration is rewritten. Contract: `docs/app-api.md`, "Website settings: appearance, logo_dark, unavailable_products".
- Storefront, behaviour change to note (owner decision 2026-12-02): a store with no `branding.appearance` now renders LIGHT. The page no longer turns dark by itself on a phone in dark mode; `system` keeps that behaviour and `dark` is always dark. The mode is set once on the root (`data-theme`). No shopper-facing toggle.
- Storefront: with a dark appearance the dark logo is used when set; otherwise the regular logo sits on a light plate where the header follows the page background. Header: a visible Account entry (desktop and phone menu); with no merchant menu of its own, the catalogue's active categories (nested, dropdowns without script, the items that do not fit under "More") replace the empty menu, the starter "Contact" item staying last; a parent category page lists its sub-categories' products. Footer: compact link groups (Shop, Help, Policies, Business details), empty groups omitted, legal identity from the business profile kept.
- Storefront: `catalog.unavailable_products` applies to listings, search, category counts, hand-picked and automatic collection rails, related products and the default home grid; empty rails are omitted; direct product URLs and checkout are unchanged; real stock is never touched.
- Storefront, customer authentication v2 (flag on only; flag off is unchanged): with the mobile number offered `/account/login` goes straight to the one sign-in screen (opening on the merchant's country, +973 for Bahrain, keeping the cart and the return path); a failed return shows the choices with a plain sentence instead of looping; the store's terms and privacy links point at sedra.one (no dead `/pages/terms`); the checkout notice no longer offers "Create an account" or the password note. No endpoint is disabled.

## Unreleased (QA test numbers without App Check; Core, no contract change)

- Core: `POST /sedra/customer/auth/phone/start` and `/verify` no longer require an App Check token when the number is in the fictional test range (`FICTIONAL_TEST_NUMBER`), the request is in a QA context (qa mode: a test business's publishable key or a signed QA link) and the purpose is the shopper flow. A token that is sent is still verified. Real numbers (including real numbers listed in `FIREBASE_TEST_PHONE_NUMBERS`), the `on` mode, non-QA contexts, merchant phone sign-in and every rate limit are unchanged; the `SEDRA_PHONE_APP_CHECK` default is unchanged. `/sedra/customer/auth/id-token` does not check App Check and is untouched.

## Unreleased (D15 QA mode; Core and storefront, inert until the owner sets `SEDRA_CUSTOMER_AUTH_V2=qa`)

- Core: `SEDRA_CUSTOMER_AUTH_V2` has a third value, `qa`: every D15 behaviour applies only to businesses flagged `settings.test_business = true`, to carts made up only of them, and to QA-context requests; every real business behaves exactly as with the switch off. `1` keeps its meaning; unset or `0` is off. Tests cover every D15 entry point per business kind and mode. See `docs/customers.md` "D15 QA mode".
- Core, additive: `POST /sedra/app/qa/storefront-link` (platform admins and QA identities) issues a signed, expiring private link that opens one flagged test business's storefront; `GET /sedra/sites/resolve` honours it (`qa` query parameter) only for that business, `private, no-store`, `X-Robots-Tag: noindex`. `GET /sedra/customer/auth/providers` and `/auth/phone/config` add `qa_test_numbers_only` in a QA context. No existing field changes.
- Core: the shopper SMS plan cap (25 a day, 500 a month) applies whenever the switch is not off. A session from a Firebase test number is marked a QA identity (also an existing account that signs in with one) and a test number is never linked to a real customer; cart completion by webhook also refuses a QA identity at a real business.
- Storefront: the Worker carries the QA link cookie (`fos_qa`) to Core and serves QA pages `noindex, nofollow, noarchive` and `no-store`; the phone sign-in page shows the test-number form when Core says so. Public `wrangler.jsonc` vars `FIREBASE_WEB_APP_ID` and `FIREBASE_APP_CHECK_SITE_KEY` for every storefront environment (App Check stays not enforced).
- Nothing in this change enables SMS, a payment provider or any production configuration.

## Unreleased (Sedra default theme: storefront theme and Theme Store; Core starter draft and Website Studio schema; contract)

- Storefront and Theme Store, additive: the `sedra` theme (version 1, "Sedra" / «سيدرا») is the platform default and a released manifest, listed first in the Theme Store (`is_default: true`); the earlier themes keep their order in `website.schema` and keep working. Design language adopted from shadcn/ui as plain CSS (no framework, no client script): neutral tokens, a radius scale from one `radius`, hairline borders, restrained shadows, Inter and IBM Plex Sans Arabic, focus rings, button, input, card and sheet patterns, 44 px targets, one hero entrance (off under reduced motion). Original in-house SVG artwork per industry (`retail`, `cafe`, `beauty`, `services`, `fashion`), no photographs or third-party assets.
- Core, additive: website configuration gains `branding.spacing`, `branding.art` and `hidden` on every section; `website.apply_template` gains `mode` (`replace` | `switch`, a content-preserving theme switch) and `industry`; `website.schema` gains `part: "studio"` (the Website Studio contract); `website.generation_schema` gains `industry` and returns the Sedra `preset`. A new website starts on the Sedra theme.
- Core: a newly created business gets a professional website DRAFT from the Sedra theme and its industry preset (real data only, marked `assisted_by: template`). Never published.
- Core, behaviour change to note: `getSite` now creates the Sedra default draft for ANY tenant that has no website row yet, existing businesses included (not only newly created ones), as a draft only: nothing is published and no existing website row, draft or published site is touched.
- Storefront and Core, owner decisions 2026-12-02: (1) the Sedra theme starts with premium default photographs, one hero and two banners per industry preset (15 free CC0 photographs, separate desktop and mobile WebP crops at 480/960/1600, `<picture>` art direction, hero preload; new optional `image_mobile_url` on `hero` and `image_banner`; files under `apps/media/platform/sedra-theme/`, media Worker ingest rule and `tools/media/upload-sedra-theme-photos.mjs`: needs a media Worker deploy and one upload run); sources and licences in `docs/evidence/sedra-theme/LICENSES.md`. (2) Digits: Western 0-9 is now the default on Arabic pages too; Arabic-Indic is a per-business option (`numerals` in the tenant settings via `business.profile.update`, sent as `tenant.numerals`); Arabic goldens regenerated.
- Contract: `docs/contracts/website-studio.md` (proposed for Apple Build 17, D17). Evidence: `docs/evidence/sedra-theme/`.

## Unreleased (D16 PR 4: Arabic and RTL consistency, accessibility and Lighthouse evidence; storefront only)

- Storefront, digits (criterion 7): one digit system for every number and date on Arabic pages, set per business by `tenant.numerals` (`arab` or `latin`; Core does not send it yet, so every store uses the default, `arab`, until it does). It is held per request (AsyncLocalStorage, `nodejs_compat`) so concurrent requests never mix. The footer year, account dates and the product quantity field follow it; a quantity typed in Arabic-Indic digits is accepted. Merchant-written text (pickup address, hours) is shown as written.
- Storefront, visual: feature icons and the verification and confirmation marks are one line-icon set (no emoji or text glyphs); product photo frames are filled on phones (`cover`, 4:3, no more small start-aligned photo); feature item titles are h2 (heading order).
- Search, sort and filter views are ordinary crawlable pages (Lighthouse scores their SEO, and both a robots meta and a robots.txt rule fail `is-crawlable`); they consolidate on the list's canonical. An empty category stays `noindex`.
- Evidence (criterion 3): `test/evidence/` runs axe-core 4.10 and Lighthouse 12.8.2 against a local storefront on 8 page types x EN/AR; results in `docs/evidence/d16/`. `@axe-core/playwright` 4.10.2 added as a dev dependency (open source, test only).
- No contract, API or Core change.

## Unreleased (D16 PR 3: search, discovery, metadata and structured data)

- Core, additive: `GET /store/sedra/search?q=&category_id=` (and `/store/foulad/search`) returns a page of ids (`limit` 1..200, default 100, `offset`; `{ product_ids, count, limit, offset, has_more, truncated }`, 429 `rate_limited` with Retry-After above 120 requests a minute per business and address) for the publishable key's business only (`TenantScope.productIds`, published products): Arabic-aware matching over English and Arabic titles and descriptions, handle and SKU, with Arabic folding (alef forms, ya and alef maqsura, ta marbuta, diacritics, tatweel, Arabic-Indic digits). No new reason codes. Medusa's `/store/products` is unchanged. Not yet deployed: the storefront falls back to Medusa's own `q` filter while the route is absent.
- Storefront, discovery (criterion 1): `/products` uses it, shows 24 per page with Previous/Next, an in-stock-only filter and a price sort applied to the whole result (in-stock first, each group exactly by price); an unknown category is a 404; search, sort and filter views are `noindex`.
- Storefront, metadata (criterion 2): the default language lives at the clean URL and the other at `?lang=`; every page declares itself canonical, lists en, ar and x-default (reciprocal), and carries og and Twitter tags with an image (product photo, else site image, else logo). A page without a merchant description gets a generated one; the site-wide description is the home page's only. Preview tokens are no longer echoed into any URL or link. A page without a favicon gets a derived one (no more 404). Product JSON-LD has no null or empty field and carries the cheapest real delivery option; breadcrumbs on products and categories; Store JSON-LD adds the profile address. The sitemap lists categories, content pages and every product (paged reads, `lastmod`, language alternates).

## Unreleased (D16 PR 2: merchandising and price clarity; storefront only)

- Storefront, merchandising (criterion 8): every product page has a related-products rail (same category, in stock first, at most four, the product itself excluded; a product without a category gets the store's newest in-stock products). Sold-out products only follow an in-stock one and a rail with nothing orderable is hidden. Collections, the default home and the product list read the catalog maximum and put in-stock products first before cutting to the limit, so sold-out products no longer lead; curated `product_ids` picks keep the merchant's order. Cost: one more cached catalog read and one live stock read per product view.
- Storefront, price clarity (criterion 6): the shipping row of the cart and checkout summary reads "Calculated next" until a delivery option is chosen (it showed 0.000). A price-basis statement on the product page, cart and checkout summary comes from Core's `vat_registered` and `charges_vat`: "Prices exclude VAT. VAT is added at checkout." for a business that charges VAT, "No VAT is charged." for one that is not registered, and nothing when Core does not say.
- No contract, API or Core change.

## Unreleased (D16 PR 1: phone navigation and named states; storefront only)

- Storefront, phones: a no-JavaScript menu (`<details>`) in the header lists the shop and the site's header links, which were hidden below 761 px. Header logo, footer links, chips, quantity steppers, FAQ and delivery summaries, and the Remove button are at least 44 px; the search page has an h1; every page title names the store; empty-listing, cart, checkout and account pages are `noindex` (meta and `X-Robots-Tag`).
- Storefront, named states (D16 criterion 5): one `EmptyState` (heading, one sentence, one recovery action) for the empty cart, no search results (with category suggestions), empty category, and the account's empty orders, wishlist and addresses; the cart flags a line above the available stock with "Change to N" and a sold-out line with its Remove button. The other states (404, 500, 503, sold out, out-of-stock option, store closed, coming soon, declined payment) are unchanged and now covered by EN/AR goldens (`test/golden/state-*.html`).
- No contract, API or Core change. No new script, cookie or tracking.

## Unreleased (engineering skills v1.14.0 pin)

- Cloud sessions: the pinned Sedra Agent Skills move from v1.13.0 to v1.14.0 (`.claude/settings.json`, commit `e4d6028`, tag `v1.14.0`). The SessionStart hook reports `Sedra skills: N/5 pinned plugins installed (v1.14.0)`. The same five plugins stay enabled. The environment setup script must archive the same commit (`docs/environment-inventory.md`); that is an environment change the owner applies. No runtime or product change.

## Unreleased (automatic image sizes and mobile LCP, D14)

- Catalog photo sizes are made automatically. A new subscriber on `product.created` / `product.updated` (`subscribers/catalog-image-sizes.ts`) and an hourly repair job `foulad-catalog-image-repair` (`jobs/catalog-image-repair.ts`) write the missing `-w480|960|1600.webp` next to each imported catalog photo, reusing `lib/foulad/catalog-images.ts` (derived keys only, originals never touched; the operator script is unchanged). Hourly the job covers products changed in the last 48 hours, at 03:xx UTC the whole catalog; at most 600 images per run. No migration. Both are no-ops without `MEDIA_INGEST_URL` / `MEDIA_INGEST_TOKEN` and stop with `CATALOG_IMAGES_AUTO=0`. `optimiseCatalogImages` takes an optional `concurrency`; `liveCatalogImageDeps` an optional product/time scope. Check: `tools/e2e/catalog-images-acceptance.mjs` (read-only; qa-shop must report 0 missing).
- Storefront, first screen: the first product card (home, list, carousel) loads eagerly at high priority and the second eagerly; the first image-bearing section among the first three is the lead. An overlay hero image is now a real `<img>` with 480/960/1600 sources, high priority and a head preload (before: a CSS background without sources). A hero with a section background colour keeps the CSS background. Product-card `sizes` follow the layout: the editorial layout is one page-wide column on phones (was assumed half the screen), carousels use their 220 to 260 px columns, and the Theme Store collection variants use their own column counts (`cardSizes()`).
- Storefront, fonts: with `INLINE_FONTS=1` (set on all four environments) the Worker inlines the `@font-face` rules (rebuilt from validated fields, `font-display: swap`, edge-cached 6 hours) and preloads the shopper's language's regular face instead of linking Google's blocking stylesheet; it falls back to the link when the rules are not available. The CSP is unchanged and no JavaScript was added (ADR 0006).
- Storefront, Core reads (server response time): the edge cache of public reads (tenant, site, categories, product lists, delivery options) never stored anything in production-shaped traffic. Core answers each of those with `Vary: x-publishable-api-key, accept-encoding` (its compression layer adds the second field) and the Worker refused every `Vary` except the key and `Origin`, so every call was a miss (only the verification read, which is not compressed, was cached). `accept-encoding` is now accepted (the Worker's fetch decodes the body, so the stored text is the same whatever was negotiated). Rules, TTLs (60 s with stale-while-revalidate, categories 120 s, products 30 s) and keys are unchanged. Local measurement against the real Core: the 4 cacheable reads drop from about 150 to 300 ms each to 0 ms on a repeat view, leaving only the live stock read. The site answer is now stored only when it is `published` (a preview or an offline `unpublished` answer always reads live). The product page starts the payment-method reads (for the can-order check) with its first round instead of after the product. HTML stays `private, no-store`; carts, customers, orders, signed-in reads, `preview`, `campaign_preview`, `cart_id`, `token` and every non-GET still bypass.
- Not included: the anonymous HTML cache (parked PRs #75 and #94); documents stay `private, no-store`. Docs: `docs/storefront.md` (Images and mobile LCP), `docs/deployment.md`, `docs/environment.md`.
- Test impact: the seven legacy-theme golden pages change (card `sizes`, one CSS rule); regenerate with `UPDATE_GOLDEN=1 node --test test/theme-golden.test.mjs` after merging other golden changes.

## Unreleased (D6 campaign opportunities: the marketing specialist's deterministic recommendation)

- Fix (QA harness): `campaign-opportunities-acceptance.mjs` read the opportunity list as `data` instead of `data.opportunities`, so `check` and `cleanup` crashed on production (owner-run D6 check, 2026-12-02). Test tooling only.
- New model `foulad_campaign_opportunity` in the `foulad_campaign` module (generated migration `Migration20261201150359`; unique on business + occurrence).
- New job `sedra-campaign-opportunities` (every 15 minutes, behind `SEDRA_CAMPAIGNS`, unset = off): once a day, one opportunity per upcoming calendar occurrence inside the business's lead days, built only from its stock, best sellers (last 90 days and last year's event window), maximum discount, promotions and website status; every proposal line cites evidence; out-of-stock and unpublished products are never proposed; an offer only up to `max_discount_pct` (none by default). Works with the Living Office and Business Workspace flags off; no AI.
- Notifications `campaign_opportunity` (sender `marketing`): one at creation and a day-before reminder at 10:00 business time if still open or its campaign is unscheduled; exactly once across workers (insert on conflict, conditional `update ... where notified_d1_at is null`). `requires_action` clears on convert, dismiss, expiry, and when the campaign is scheduled or cancelled.
- Capabilities and app routes: `campaigns.opportunities.list` / `.get` (viewer), `.convert` (manager; assistants may convert to a DRAFT campaign), `.dismiss` (manager, people only). Contract: docs/app-api.md "Campaign opportunities".
- `productPerformance` and `websiteStatus` are exported from `capabilities/intelligence.ts` (unchanged behaviour for every report).
- New qa-shop production check `tools/e2e/campaign-opportunities-acceptance.mjs` (`seed`, `check`, `cleanup`): Living Office off, one opportunity and one notification per occurrence, no duplicate or premature D-1 reminder, out-of-stock products never proposed. QA Shop only.

## Unreleased (Build 16: self effective-permissions read)

- Additive: `GET /sedra/app/me` `businesses[].permissions`, `GET /sedra/app/businesses/{t}/experience` `permissions` and `tenant.config.get` `your_permissions` return the signed-in identity's own effective business permissions (`payments.record`, `payments.confirm`, `payments.refund_record`, `payments.reverse`, `expenses.record`) as `{ allowed, source }`, so Sedra Apple can hide actions the person cannot use. Read-only, own record only; enforcement is unchanged. MCP parity through `tenant.config.get` (machines report `source: machine`, never allowed).

## Unreleased (Build 16: notification inbox archive)

- Additive: `POST /sedra/app/notifications/archive { ids?, all?, tenant_id?, specialist?, before?, include_action_required? }` (and `/foulad/...`) returns `{ archived }`. It soft-deletes only the caller's own inbox items, which then leave `GET /notifications`, `unread_count` and `/notifications/summary`. Unresolved action-required items (pending approvals) are skipped unless `include_action_required: true`. Idempotent; another person's ids match nothing. Sedra Apple device tests can start from a known inbox.

## Unreleased (D12: product text validation target)

- Additive capability `catalog.products.validate_text` (read-only, operator, vendor-aware, MCP yes): validates a drafted product title or description (English and Arabic) without saving: plain text only, limits, advisory warnings, `changes` against an existing product, `normalized_patch` for `catalog.products.update`. Prerequisite of `marketing.product_description_draft@1` (Sedra Apple Build 16+). Contract: `docs/contracts/product-text-validation.md`. `docs/mcp-coverage.md` regenerated (249 capabilities; only the new row and the totals changed).

## Unreleased (D12: two more Living Workforce skills on existing capabilities)

- Two deterministic skills on the existing engine, behind `SEDRA_LIVING_WORKFORCE` (off in production) and off for every business until a manager or owner enables them: `manager.large_order_review` (Khalid; reads `orders.list`; one alert per large open order, business currency only; resolves when ready, fulfilled or canceled) and `marketing.product_content_check` (Noor; reads `catalog.products.search`; one alert per published product without a photo or description; daily; never edits a product). Read-only, no model call, zero running cost. They appear in `workforce.skills.list` (additive) with en/ar text and parameters (`amount`; `check_images`, `check_description`, `min_description_length`). Covers catalogue ids `manager.large_order_review@1` and `marketing.product_content_check@1`.

## Unreleased (owner-approved test cart clean-up, report first)

- Run-once migration script `foulad-test-carts-cleanup-2026-12-02` for the six abandoned test carts a storefront assessment left on Foulad Store on 2026-12-02. First deploy only reports (empty approved list): per candidate cart it logs the id, created_at, line-item count, product handles and the booleans of the real-data proof (email null or `@example.com`, no customer, phones null or the fake number), plus `foulad-test-carts-cleanup: candidates=N verified=N approved=N applied=N`. It never logs an email, phone or address. A later apply step (new script name, explicit approved ids) soft-deletes only verified, approved carts; more than 10 candidates is refused.

## Unreleased (D15 slices 5 and 6: sign-in UI, reconfirmation UI, default legal templates; flag off by default)

- Storefront, behind `SEDRA_CUSTOMER_AUTH_V2` (Core announces it; flag off = the earlier pages). ADR 0019.
- Premium mobile-first sign-in in English and Arabic: mobile number first (international, defaulting to the merchant's country), Apple and Google as alternatives; no email, password or guest entry. The code step is a page of its own with `autocomplete="one-time-code"`, WebOTP where supported, a resend countdown and translated errors; its only script is one nonce script with no third-party host. No tracking or analytics added.
- The cart is kept through sign-in: the store returns the shopper to the page they left (checkout) after the central sign-in, with the guest cart attached to the account.
- Session cookies (`fos_ct`, `sedra_ct`): 30 days for a v2 token (14 otherwise), renewed when used after a day, dropped after 90 days from the real sign-in.
- Claim an earlier account at `/account/earlier` (password or mailed code); checkout review shows Core's revalidated total and sends the confirmation; a changed total sends the shopper back with the EN/AR explanation (nothing ordered or charged).
- Additive: `GET /store/sedra/carts/:id/checkout-policy` also carries `customer_auth_v2`.
- Default legal templates (terms, privacy, bundle): no guest wording; sign-in, no automatic merging, 30/90 day session, 24 month inactivity closure, 12 month sign-in security records.
- Deploy: the storefront Worker needs a deploy (protected, owner approval) and the flag stays off until the owner enables it.

## Unreleased (D15 criterion 8 and booking deposits; flag off by default)

- Behind `SEDRA_CUSTOMER_AUTH_V2` (off: unchanged). ADR 0019.
- Booking deposits need a signed-in customer (no guest payment bypass): booking payment start, payment sessions on a collection without a cart, and deposit capture; the engine refuses a deposit booking without a customer. A guest hold follows the person who signs in (booking token as proof). Bookings with no online payment stay open to guests.
- Additive: `POST /store/sedra/carts/:id/checkout-confirmation` (and `/foulad`): revalidates prices, discounts, tax, delivery fees and stock and returns a snapshot plus a one-time token. Payment-session creation and `POST /store/carts/:id/complete` require it in `X-Sedra-Checkout-Confirmation`; a change answers 409 `total_changed`, `stock_changed`, `payment_amount_changed` or `confirmation_required` with an EN/AR explanation and a fresh confirmation (nothing ordered or charged). The payment amount always equals the revalidated total (cash on delivery included). Completion is idempotent and concurrency-safe (lock per cart plus a re-check in the completion workflow hook).

## Unreleased (D15 slices 3 and 7: SMS plan, international numbers, QA path; flag off by default)

- Behind `SEDRA_CUSTOMER_AUTH_V2` (off: unchanged). ADR 0019.
- SMS plan enforced by Core: at most 25 a day and 500 a month (stored limits above are cut, administrators cannot raise them: `sms_cap_exceeded`); existing per-number and abuse limits stay. Additive: the platform-admin overview carries `plan` with the 50/80/100% thresholds, and each threshold is recorded once a month (`platform.shopper_phone.usage_threshold`).
- International numbers: with the flag on the default allows Bahrain (+973) only (flag off: the six GCC countries, unchanged); new SMS setting `extra_countries` (default none, platform admin) adds any other country; the phone field defaults to the merchant's country (`GET /sedra/customer/auth/phone/config` with a store key).
- QA path: only `settings.test_business = true` businesses count a test-only phone method as live and accept a Firebase test number as a verified contact; accounts made with a test number are QA identities. Real businesses never do.

## Unreleased (D15 slices 2 and 4: identity, claims, sessions, data lifecycle; flag off by default)

- All behind `SEDRA_CUSTOMER_AUTH_V2` (off: unchanged). ADR 0019, `docs/privacy-retention.md`.
- No silent join: a sign-in never joins an account by email; a proven-email conflict gets its own account and `claim_available: true`.
- Phone sessions see their own account's history (dormant numbers still cannot enter an account); a phone verified by SMS is a strong, recent proof; export, deletion, correction and other `phone_strong` routes need a strong sign-in within 10 minutes for every session type.
- Additive: `POST /sedra/customer/account/claim/earlier` and `claim/email-code` (two proofs, no merge of accounts with orders, audited). A mailed code never claims an account whose address was never proven (`claim_email_unproven`); wrong proofs are limited durably per account (`claim_locked`). `claim-orders` also matches a verified phone, only to orders carrying that verified number (never a delivery phone).
- Session: 30 days rolling, 90 days maximum; refresh answers 401 `session_expired` after 90 days.
- New daily job `sedra-customer-lifecycle`: inactive accounts closed after 24 months with a 30 day notice (orders kept), sign-in security records purged after 12 months, legal/security hold supported. The job may write only `customer` markers, customer sign-in audit entries and SMS counters (allowlist enforced and tested): orders, payments, refunds, payment records, invoices, receipts, reservations and the audit entries tied to them are never deleted or anonymised. The notice goes by verified email only (no SMS); an account without a verified email (phone only) is never auto-closed (owner decision); it can still ask for deletion with a strong sign-in.

## Unreleased (D15 slice 1: customer authentication v2, checkout policy; flag off by default)

- New release flag `SEDRA_CUSTOMER_AUTH_V2` (default off; only the exact value `1` turns it on). Off: every behaviour below is unchanged, including guest checkout as the platform default. Nothing in this change activates a method, a paid service or a configuration. ADR 0019.
- Flag on, checkout: every checkout needs an authenticated customer with a verified contact. `resolveCheckoutPolicy` ignores the business's `guest_checkout` setting (reported as `business_setting`, `source: "platform_policy"`), a cart that belongs to no business follows the same rule, and the three enforcement points (payment session, `POST /store/carts/:id/complete`, the `completeCartWorkflow` validate hook) refuse guests. With no operational method (phone, Apple, Google) checkout is refused with `sign_in_unavailable`, never opened to guests. In-person device vending carts stay exempt.
- Flag on, merchants: `checkout.settings.set { guest_checkout: true }` is refused (`guest_checkout_not_available`); `false` and `null` store nothing and return the platform policy.
- Flag on, retired for customers (API): `POST /sedra/customer/auth/email/{start,verify}` (and `/foulad` aliases), the stock customer password routes `/auth/customer/emailpass*` and customer self-registration `POST /store/customers` answer 403 `customer_sign_in_method_retired`. Merchant, vendor and platform sign-in (`/auth/user/emailpass`, the app email-code namespace) are untouched.
- Additive: `GET /sedra/customer/auth/providers` carries `customer_auth_v2` (and, with the flag on, reports `email: false` with reason `not_offered_to_customers`); `GET /store/sedra/carts/:id/checkout-policy` and `checkout.settings.get` carry `customer_auth_v2`; `source` can be `platform_policy`; `password_registration` is false with the flag on.
- Storefront: reads `customer_auth_v2` from the providers answer; with it on the sign-in page has no password link, no email form and no "continue as guest", and `/account/register` and the password login go back to the sign-in choices.
- Not in this slice: linking and auto-join, international numbers, migration and claims, the new sign-in UI, legal templates, the QA path (D15 slices 2 to 7).

## Unreleased (dependency security hygiene, D13)

- Security. Shipped dependency advisories closed (`npm audit` reports 0 for the backend, the MCP gateway and the storefront; before: backend 1 high and 62 moderate, gateway 3 high, storefront 3 high, 0 critical).
- Backend: `sharp` ^0.34.5 -> ^0.35.5 (locked 0.35.6; libvips and libheif advisories; used for media and catalog image processing only, supersedes Dependabot PR 28). `glob` is pinned to 14.0.6 under `@medusajs/cli`, `@medusajs/framework` and `@medusajs/admin-bundler` through scoped `overrides` (Medusa 2.23.1 pins glob 14.0.2 exactly; glob 14.0.2 to 14.0.5 has the `ignore` brace-expansion advisory GHSA-qxr8-q827-836c). The override is scoped so test-only tools keep their own glob 7. Remove it when Medusa ships glob 14.0.6 or later.
- MCP gateway and storefront: `ws` pinned to 8.23.1 through `overrides` (wrangler's miniflare pins ws 8.21.0, advisory GHSA-37g9-w4hg-h9qr, memory exhaustion in `ws` 8.0.0 to 8.22.2). Development tooling only: neither Worker bundle contains it.
- New `docs/security/upstream-alerts-not-shipped.md`: owner decision to keep the upstream Medusa alerts open, with the evidence (Dockerfile and Worker inputs, `npm audit` on the three shipped lockfiles, Worker bundle contents).
- No runtime behaviour changes. The root `yarn.lock`, `www/` and `packages/` are the upstream Medusa tree: they are not built into any Sedra deployment and the upstream-boundary guard forbids editing them, so their Dependabot alerts and pull requests are not actioned here.

## Unreleased (brand standard in Arabic, and Arabic price separator)

- Brand: the official name is English **Sedra** and Arabic **سيدرا**, everywhere people or AI assistants see it (owner decision 2026-12-02, permanent). The earlier Arabic spelling is replaced in 22 files: MCP gateway strings and consent page, storefront account and engine text, backend error and notification text, AI connection steps, email codes, legal-page templates (privacy, terms, pages bundle), demo data, tests and e2e. The only exception is `docs/naming.md`, which quotes the sidr tree's own word when explaining the name's origin.
- Guard: `tools/guard/brand-name.test.mjs` (run in `foulad-ci`) fails when the earlier spelling, with or without vowel marks, appears in any tracked file under `foulad/` other than `docs/naming.md`.
- Fix (launch-blocking, storefront): Arabic prices showed no decimal point, so «١٫٨٠٠ د.ب.» (BHD 1.800) read like «١٨٠٠». `Intl` for `ar-BH` emits U+066B (decimal) and U+066C (thousands), and Tajawal, like other webfonts a merchant can choose, has no glyph for them. Arabic pages now keep Arabic-Indic digits and use an ASCII `.` decimal and `,` group separator, which every font draws and which keeps the digits in reading order: «١.٨٠٠ د.ب.». Fixed once in `money()`; it covers cards, product page, cart, checkout, delivery fees, order and account pages, and service prices.
- Arabic pages now use one digit system for numbers: stock text («تبقّى ٣ فقط»), result counts, quantities, the cart badge, photo counters, checkout step numbers and service durations go through the new `num()`/`fmt(..., locale)`. Identifiers (order numbers, phone numbers, merchant-entered text) keep their own digits. English pages are unchanged.
- Tests: formatter unit tests (en and ar, no U+066B/U+066C for any currency), a Tajawal glyph-coverage check, and a Chromium test with iPhone 13 emulation (`npm run test:browser` in `apps/storefront`) that renders real Worker pages with Tajawal and asserts the separator has non-zero width and is drawn by Tajawal. Storefront golden files for Arabic themes were regenerated (digits and separator only).
- Deploy: the storefront Worker needs a deploy for the price fix to reach shops (protected, owner approval). Backend, MCP gateway and legal-template changes ship with their normal deploys.

## Unreleased (EG-001: engineering skills in cloud sessions)

- Cloud sessions: the SessionStart hook reports `Sedra skills: N/5 pinned plugins installed (v1.13.0)`. The pinned skills are installed by the environment setup script, before Claude starts (`docs/environment-inventory.md`).

## Unreleased (D11 Living Workforce engine, wave 1)

- One shared, server-side engine for every specialist (`lib/foulad/workforce`, module `foulad_workforce`, job
  `sedra-living-workforce` every 5 minutes, subscriber on order, payment, preparation, approval and inventory events),
  behind the new release flag `SEDRA_LIVING_WORKFORCE` (unset = off). Every skill is off per business until a manager
  enables it.
- Test businesses (qa-shop): workforce notifications go through `notifyUsers`, so the QA isolation of #142 applies (only
  QA identities are notified); the specialists' system actors read their own test business's approvals to monitor them,
  and `workforce.specialists.status` hides approvals of a test business from non-QA callers.
- CI: `test:integration:http` runs with a 6 GB Node heap. The suites share one process (`--runInBand`) and the run had
  reached the default 4 GB limit (out of memory, exit 134) once two more suites were added.
- Engine guarantees:
  - schedule and deadline triggers, and event triggers coalesced per 30-second window with a trailing run;
  - exactly-once runs (unique per business, skill and trigger) and threshold episodes (one open episode per subject
    across specialists, which fires once, escalates once per level and re-arms when cleared);
  - persisted run state with leases, retry with backoff (1, 5 and 15 minutes, 3 attempts) and recovery of runs whose
    worker died;
  - least-privilege system actors (`sedra_workforce:<tenant>:<role key>`, channel `workflow`; sensitive
    capabilities can never be declared);
  - a daily notification budget per business, token accounting on every run, and dry runs recorded as such.
- Five deterministic skills:
  - `inventory.stock_watch`;
  - `sales.preparation_watch`;
  - `finance.unpaid_followup`;
  - `manager.approvals_watch`;
  - `manager.daily_briefing`, with an optional AI focus line, off by default, through the native-AI controls.
  - All text is bilingual (en/ar).
- Capabilities (Sedra app and MCP): `workforce.specialists.status` (what each specialist is doing now, completed,
  needs attention, outcomes), `workforce.skills.list`, `workforce.runs.list`; people only: `workforce.skills.configure`,
  `workforce.skills.run` (`dry_run` or `execute`).
- Notifications: new type `workforce` and preference category `workforce`, with `data.sender_role` and `data.i18n`.
- Shared files: `Actor.type` adds `system`; `CapabilityContext.channel` adds `workflow`; `featureEnabled` adds
  `living_workforce`.
- Migration `Migration20261201154659` (generated) creates `foulad_workforce_skill`, `foulad_workforce_episode` and
  `foulad_workforce_run`.
- Readiness report for Business Workspace and Living Office: docs/reports/business-workspace-living-office-readiness-2026-12-01.md.

## Unreleased (vendor-seat isolation and three-decimal amounts, D13)

- Security fix. A marketplace vendor seat saw the whole order's tax lines in `orders.get`: `taxes.items` and `taxes.shipping` (and the shipping discounts in `discounts`) now cover only the vendor's own items (`taxes.shipping` is 0 and `shipping_methods` is empty: shipping belongs to the business). Totals and subtotals were already the vendor's share.
- Security fix. `GET /businesses/{t}/reports/sales`, `/reports/transactions` and `/reports/marketplace` (and the `/foulad/app` aliases) returned the business-wide report to a vendor seat. They now answer 403 `forbidden` for vendor seats, like the matching capabilities (`finance.sales_report`, `finance.transactions`, `finance.marketplace`), which were never vendor-aware. Owners, managers and viewers of the business are unchanged. The vendor dashboard route and the vendor-aware report capabilities were checked and are vendor-scoped (see docs/finance.md).
- Fix. Three-decimal (BHD) amount checks accepted or refused by float noise: `delivery.options.create` / `.update` refused valid fees such as 1.005 and 4.03 (`Math.round(n * 1000) === n * 1000`). One shared check (`hasAtMostDecimals`, tolerance-based, `src/lib/foulad/money-precision.ts`) now backs the delivery fee, expense amounts and offline payment amounts. A fourth decimal (1.0005) is still refused.
- Security fix. `orders.get` returned the whole order's `paid_total` and `refunded_total` to a marketplace vendor seat. Both fields are now omitted for vendor seats (payments, refunds and `payment_summary` were already withheld; a vendor sees only its own items and amounts). The business team is unchanged.
- Security fix. Audit of every app route under `/businesses/{t}/` (and its `/sedra/app` alias): business-wide reads that a vendor seat could reach at viewer level now answer 403 `forbidden` (`reason: vendor_seat`) through `assertNotVendorSeat`, like the matching non-vendor-aware capabilities: `GET customers`, `GET customers/{id}` (the business's customers, order counts and totals), `GET entitlements`, `GET modules`, `GET sales-channels`, `GET setup`, `GET website`, `GET website/versions`, `GET vat` and `POST domains/{id}/check`. Routes that already refuse vendor seats (every `tenantFor` above viewer), run non-vendor-aware capabilities, or are vendor-scoped (`dashboard`, `experience`, `inventory/export` and `/import`, `finance/expenses/*`) are unchanged.

- Security fix. A marketplace vendor seat no longer sees subscription information. `GET /businesses/{t}/experience` returns `entitlements.plan: null` for vendor seats (features and limits are unchanged, so the app still shows what the plan allows), and `tenant.config.get` returns `settings.payment_providers: []`. No plan price, billing period, invoice, payment method or subscription status was reachable by a vendor seat elsewhere: `billing` routes need manager, and the dashboard's `subscription_issue` attention item is not built for vendor seats. Test in `vendor-seat-isolation.spec.ts`.

## Unreleased (QA isolation for approvals, release blocker for the first real order)


- Fix: `GET /sedra/app/approvals` returned every business's approvals to a platform administrator, newest first, capped at 100, so ~150 pending approvals from automated QA runs on the test businesses hid a real business's approval. Approvals of test businesses (`settings.test_business`) are now listed to QA sessions only (`qaSession`, developer sign-in, test credentials); platform administrators and real owners never see them. A real business's approval is never excluded.
- Additive on `GET /sedra/app/approvals`: `tenant` (id or handle), `limit`, `cursor`, and the response fields `count`, `next_cursor`, `by_business` (pending count per business). Default shape unchanged. `POST approvals/:id/decide` takes an optional `reason`, kept in the rejection's audit row. Contract: `docs/contracts/approvals-qa-isolation.md`.
- Same rule everywhere a real person sees approvals or QA activity: `/me` `pending_approvals` (equals what the list shows), the Medusa admin approvals API, notifications (recipientsFor no longer adds platform administrators for a test business; push and inbox for approvals and every other test-business item; the inbox, unread count and summary hide stored ones), `reports.daily_briefing`, the Living Office approvals summary, the business brief, and the MCP/agent `approvals.list` (a non-QA credential gets an empty list for a test business).
- New job `foulad-expire-test-approvals` (every 30 minutes): pending approvals on test businesses older than 2 hours become `expired`, with an audit row each (`approvals.expire_test`). Real businesses are never touched.
- Test hygiene: the e2e suites (`app`, `core`, `merchant-ai`, `offline-payments`, `purchase-journey`, `payments`, `website-editing`) reject, as the QA owner and with a reason, every approval they created (`tools/e2e/lib/approval-cleanup.mjs`).
- `notifyUsers` logs one info line per test-business item with counts only: `[sedra] qa-isolation notify tenant=<id> type=<type> kept=<n> dropped=<n> admins_in_input=<n>`.
- `GET /sedra/app/admin/approvals?include_test=1` is removed (the parameter is ignored): QA approvals are reachable through QA sessions only, never by a platform administrator.
- `/me` `pending_approvals` for a platform administrator now counts every pending approval of a real business, including one requested by a QA credential.

## Unreleased (AI website editing: presentation in the draft, one validation outcome, no live side door)

- Additive except where noted. Contract: docs/contracts/website-editing.md (and apple-fm.md).
- AI-assisted edits (MCP API clients and the Sedra app's on-device AI) may change presentation in the website DRAFT directly: `branding` (merged one level deep), `navigation`, `footer`, plus `announcement`, `seo`, `home`, `pages`. No per-change approval; the draft is never live and publishing stays an approval. This replaces the earlier approval design for these keys.
- Business name, logo, favicon, contact details and social links belong to the central business profile: AI changes to them in the draft are refused with `profile_owned_key` (use `business.profile.update`, whose D10 rules apply). The profile wins when the site is rendered; the draft values stay as a fallback.
- Validation severity split. Mandatory (errors): content safety, links (store paths or own domains), media library, schema and technical limits, references, text contrast 4.5:1 (new for site colours), data integrity. Advisory (warnings for everyone): section counts, text-length recommendations, heavy animations, carousel and featured counts. `text_too_long`, `too_many_items`, `limit_exceeded`, `animation_not_allowed` are no longer errors for AI; `section_not_generatable` stays one. The on-device generation schema keeps the recommended defaults.
- `website.update_draft` dry run returns one outcome identical to `website.validate_draft` (`valid`, `issues`, `warnings`, `normalized_patch`); the earlier top-level `valid` that could contradict `validation.valid` is gone (`errors` and `validation` remain as restatements). The write uses the same outcome for every caller of the capability and answers 400 `draft_validation_failed` on `issues`. The Sedra app's `POST website/draft` for people is unchanged.
- Behaviour change: `storefront.content.update` (deprecated) no longer writes the live tenant content or theme colours; it writes the website draft through the same validation and goes live only with `website.publish`. Input unchanged; response keeps `content` and `theme_colors` and adds `applies_to`, `published`, `draft_revision`, `warnings`.
- `website.schema` returns `editing_contract` (keys, mandatory rules, advisory recommendations, media fields, every validation code with its severity); `part: "contract"` returns only it.

## Unreleased (website unpublish and republish, D8)

- A merchant can take the published website offline and bring it back exactly as it was: `POST website/unpublish` and `POST website/republish` (owner in the app, like publishing; `dry_run` supported), capabilities `website.unpublish` and `website.republish` (sensitive: AI assistants only create an approval request, shown as the existing `website_publish` review). Contract: `docs/contracts/website-unpublish.md`.
- Nothing is lost: the published version, the draft and the version history are kept; republish shows the last published version again without creating a version. A person's publish or rollback while offline also brings the website back.
- Storefront: while offline every public page is a minimal, bilingual (en/ar), mobile-first "temporarily closed" page with the business's name, logo and contact details; HTTP 503 with `Retry-After: 3600`, `no-store`, `noindex` (temporary closure keeps the store's search ranking). Account and order pages stay available. `GET /store/sedra/site` adds `published_state: "unpublished"` and `unavailable` in that state only.
- Checkout and bookings: payment sessions, cart completion (also by payment webhook) and website bookings of an offline store are refused (403 `website_unpublished`). A cart already paid before the website went offline still completes. Vending machines, staff-made orders and marketplaces are not affected.
- Scheduled publish: unpublishing voids a pending schedule (`outcome.reason: website_unpublished`, audited); scheduling while offline is refused; the job voids a due schedule that raced an unpublish (publish refuses it with a compare-and-swap).
- Reads: `published_state` (`live` | `unpublished` | `never_published`), `unpublished_at`, `unpublished_by` on `GET website`, `website.get`, `website.status` (whose `published` is false while offline).
- Notifications: new type `website_status` (target `website`). Audit rows `website.unpublish` / `website.republish`.
- Migration `Migration20261201160247` (`foulad_website`): nullable columns `unpublished_at`, `unpublished_by`.

## Unreleased (central merchant business profile, D10)

- One business profile per business, the single source of truth for its public identity: trading name, legal name,
  legal entity type, CR number and branch, registered address, public contact (phone, WhatsApp, email, address),
  opening hours, logo and favicon (media library assets) and social links, each with verification status (verified /
  unverified / lapsed / missing) and source. Contract: `docs/contracts/business-profile.md`.
- `business.profile.get` (new; viewer, `platform:read`; also an on-device model tool) and `GET /businesses/{t}/profile`.
- `business.profile.update` extended (minimum role now manager; same capability, `industry` unchanged and still
  owner-only): public identity by managers and owners, legal identity by owners only. AI assistants' changes to public
  or legal fields are proposals; legal identity proposals must be approved by the owner.
- Verified legal identity comes only from business verification: every transition to `verified` records it on the
  profile; later unreviewed edits are not shown as verified.
- Storefront: `site.business` (public subset) on `GET /store/sedra/site`; the rendered configuration takes the
  profile's contact, opening hours, logo, favicon and social links over the website's own (the website's values stay
  the fallback, nothing is migrated or erased); `{{legal_name}}`, `{{cr_number}}`, `{{contact_email}}` and other
  profile tokens in website texts are resolved at render. The legal page templates now use these tokens. The footer
  shows the seller's legal name and CR when entered. The storefront's name (en/ar), logo and favicon also come from
  the profile, with the website's own values (then the business name) as the fallback.
- Media cleanup treats the profile's logo and favicon as in use.
- Migration (`foulad_business`): table `foulad_business_profile` (`Migration20261201155458`), additive.
## Unreleased (D1: customer requests reach the business)

- Fix: shoppers' cancellation and return requests (`POST /sedra/customer/account/orders/{id}/request`) were stored on the order but reached no one. Each request is now notified once (type `customer_request`, sender `sales` for cancellations and `support` for returns, requires action until a person acts, en/ar text) to the business's managers and owners (and the vendor's team on marketplace orders).
- Lifecycle `requested -> in_review -> accepted | declined -> resolved` with an append-only history (who, when, why), internal notes and an audit row per change.
- New capabilities (Sedra app, Agent API and MCP through the registry): `orders.customer_requests.list`, `.get`, `.update` (in_review, internal note; open to AI assistants) and `.decide` (accept, decline, resolve; a person's decision, a proposal for AI assistants). Accepting a cancellation runs `orders.cancel`; `orders.cancel` also resolves an open cancellation request. No new money path and no customer messaging.
- Additive: `orders.get` / `orders.list` rows add `customer_requests[]` and `open_customer_requests` (one query per page); the shopper's `requests[]` adds `updated_at`, `open`, `status_label` and `kind_label`; `can_request_*` stay false while a request is in review or accepted.
- Storage: order metadata (`customer_requests` unchanged plus `updated_at`; staff-only `sedra_customer_requests`), compare-and-swap writes, no migration. Requests stored before this change appear as `requested` (`legacy_record: true`). Store order routes strip the staff key.
- Storefront: My Account order page shows the request status in English and Arabic with the last update.
- Contract: `docs/contracts/customer-requests.md`.

## Unreleased (Build 15 order subtotals, list payment summary and reconciliation paging, lane D8 P)

- Additive. Contract: docs/contracts/order-totals-and-reconciliation-paging.md.
- `orders.get`: `item_subtotal`, `shipping_subtotal` and `discount_subtotal` from Medusa's computed order totals (vendor seats: their share, 0 for shipping and discounts).
- `orders.list`: each row adds `payment_summary` (same as `orders.get`), computed for the page in one batch (`orderPaymentSummaries`: one orders query, one ledger query). Not for vendor seats.
- Reconciliation (`GET payments/reconciliation`, `finance.reconciliation`): `cursor` paging with `count` and `next_cursor`; ties ordered by payment id. Default response unchanged apart from the two new fields.

## Unreleased (MCP gateway: tool list follows permission changes)

- The MCP gateway advertises `tools.listChanged` and sends `notifications/tools/list_changed` when a connection's usable tools change (an owner switches its access between View and Edit, or changes its permissions in the Sedra app), so the assistant gets the new tools without reconnecting. Nothing else changes: the list is still exactly what Core allows the credential.

## Unreleased (MCP: offline payment methods as owner-approved proposals)

- `payments.offline_methods.set` (cash on delivery, cash at pickup, bank transfer, card terminal, cash in store) is offered to AI assistants with Assistant access as a **proposal**: the call creates an approval request, nothing changes until an owner approves it in the Sedra app, and it then runs as that owner. Bank transfer details are never accepted from AI (`bank_details_human_only`). People: owners only, unchanged (managers still get 403 `tenant_forbidden`). Online payment providers are not part of this capability. Approval summary: "Change how customers can pay".

## Unreleased (catalog image sizes rollout)

- Media Worker: a catalog photo size (`media/<business>/products/<name>-w480|960|1600.webp`) that was not made yet is answered with the original on GET (cached 5 minutes, `x-sedra-size-fallback: original`); HEAD stays 404 so the size script still finds it. Originals are never changed.
- Storefronts: `CATALOG_IMAGE_SIZES=1` in the foulad, market, midad and sites environments, so phones download the 480 or 960 px WebP instead of the full-size original. The original stays the `src`.
- `foulad-storefront-deploy.yml` deploys the media Worker before the storefronts and stops if it fails.

## Unreleased (Theme Store v1, part 2: Essential, Editorial and Market)

- Three new themes as manifests: Essential (small catalogue, fastest path to buy), Editorial (the product is the story) and Market (many categories, repeat buying). They are listed after the seven existing themes in `website.schema` and `GET /sedra/app/themes`, so the current Apple ThemeChooser lists and applies them unchanged. `website.apply_template` builds their starter sections from real data only.
- Storefront variant vocabulary (header, hero, product_card, product_collection, category_grid, features, announcement) as CSS classes, mobile first. On every phone viewport a product is on the first screen.
- Colours: the themes use the render-time contrast tokens from #116 (`--on-primary`, `--on-accent`, `--accent-ink`, `--primary-ink`, `--on-grad`); the variant CSS adds no colour of its own except white text over the Editorial hero photo's dark scrim. The seven legacy themes render byte for byte as #116's goldens.
- Catalogue: `GET website/themes` (paging, collection/industry/modules/favourites filters, recommended, compatibility) and `GET website/themes/{id}`.
- Favourites: `PUT`/`DELETE website/themes/{id}/favourite` (idempotent).
- Preview with real products: `POST website/preview-token { theme_id }`. The draft is never written.
- Scheduled publish (theme switch at a set time): `GET/POST website/schedule`, `POST website/schedule/cancel`, and the job `sedra-website-scheduled-publish` (every minute).
  - Scheduling freezes the draft at `if_revision`; it is the owner's approval.
  - Any later edit voids it, and the team is notified (`website_schedule`).
  - Publishing creates an ordinary version, so rollback is unchanged.
  - The job publishes with a compare-and-swap (`publish(…, expected)`): the draft is published only if, in the same read, it is still the approved revision and theme. Otherwise the schedule is `void` (`snapshot_changed`) and nothing is published.
  - Editing the draft (or its theme, discarding or rolling back) voids the schedule at once and notifies the team.
  - A run left in `publishing` for more than 10 minutes is marked `failed` (`publish_interrupted`) and reported.
  - Every outcome (published, void, failed, cancelled) is written to the audit log.
- The live site now uses the theme of its published version, so a theme chosen in the draft is not live before it is published. The storefront also takes the page layout (`grid` or `editorial`) from the site payload (`site.theme.layout`, when it carries a manifest) instead of the tenant record, which is synced only at publish time. A preview therefore shows the previewed theme's layout, and the live site shows its published theme's layout. The store payload adds `site.theme.manifest`.
- Migration (`foulad_website`): tables `foulad_theme_favourite` and `foulad_website_schedule` (one scheduled row per business, unique partial index), and the column `foulad_website.preview_params`.

## Unreleased (D5 Commerce Calendar and campaign packs, part 1: Core)

- New modules `foulad_commerce_calendar` (events, 18-month occurrences, preferences) and `foulad_campaign` (campaigns and their append-only audit). Migrations `Migration20261201114627` and `Migration20261201114628`; migration script `seed-commerce-calendar-v1` writes Sedra's dataset v1 (global reference rows only) when `SEDRA_CAMPAIGNS` is on; otherwise the sedra-campaigns job seeds it on its first tick after the flag is switched on.
- GCC-first dataset v1: BH, QA, AE, OM, KW and SA national days, New Year, Valentine's, Mother's Day, 11.11, White Friday and Cyber Monday (rule), back to school (tentative), Ramadan, Gergaoon, Eid al-Fitr, Eid al-Adha and Hijri New Year (Hijri dates computed locally with ICU Umm al-Qura and tentative until a platform administrator confirms them), plus each business's own events and its anniversary.
- Campaign packs `bh-national-day@1` (Arabic-first, Bahrain red #CE1126) and `new-year@1`: announcement, accent options pre-checked for contrast, compact banner, featured-products rule. No prices or claims.
- Campaign lifecycle with snapshot approval (owner in the app, approval request for assistants), overlap refusal (409 `campaign_overlap`), stale snapshot refusal (409 `snapshot_changed`), emergency cancel, retry, failed activation after 3 attempts with a critical notification, and Hijri corrections that return linked campaigns to draft.
- `sedra-campaigns` job (every 5 minutes) and read-time `site.campaign` in `GET /store/sedra/site`. Everything is behind the new `SEDRA_CAMPAIGNS` release flag (unset = off). Contract: docs/app-api.md "Commerce Calendar and campaigns".
- Notifications: new types `campaign` (sender `marketing`) and the `campaign_opportunity` target (used from D6).
- Overlay through the site resolver: `publicSite(c, tenant, preview, overlay)` passes the live campaign record to `resolveSite`; the store route adds `on_accent` and `limits`.
- Storefront (`src/campaign.tsx`): while a campaign is live, its announcement replaces the announcement bar (slot `top`), its accent overrides `--accent` only with ≥ 4.5:1 text, and a compact banner (≤ 140 px at 375 px) and up to 8 in-stock featured products follow the hero (slot `after_hero`). No script, no animation, no CSS without a campaign: the 7 legacy themes stay byte-identical. `?campaign_preview=<token>` previews one campaign for an hour.
- Review round (#123): an invalid or expired `campaign_preview` token gives `campaign: null` (never an error) and the storefront clears its preview cookie; an overlay is hidden while its activation checks fail; each state change and its audit row commit in one transaction; the admin calendar routes and the seed script follow `SEDRA_CAMPAIGNS` (the job seeds the calendar when the flag is on); the site edge rule is never revalidated in the background or served stale (a cancel shows within about 60 s); cancelled occurrences are refused (409 `occurrence_cancelled`) and campaign views show `occurrence_status`; featured source `top_sellers_in_stock` is renamed `newest_in_stock` (what it does).

## Unreleased (Apple Foundation Models contract, Core side: D7)

- Additive. Contract: docs/contracts/apple-fm.md.
- `website.generation_schema` (`GET /sedra/app/website/generation-schema`): guided-generation JSON Schemas (site, section, campaign overlay, copy) derived from the website schema and narrowed for mobile-first output; images only by media id.
- `website.validate_draft` (`POST …/website/validate`, manager, read only): content safety, media library, full schema, theme and module compatibility, own products, categories and services, mobile-first limits; JSON-pointer issues and `normalized_patch`. Never writes or publishes.
- `website.update_draft` and `POST …/website/draft` accept `assisted_by`; AI-assisted writes are validated first and recorded in `draft_changed_by.assisted_by`.
- `ai.device_tools.list`, `ai.routing_policy`, `ai.device_usage.record` / `.summary` (people only). On-device usage is counted in the new table `foulad_ai_device_usage` (migration), apart from the cloud ledger, with no text stored.
- Security review round 1: bounded, linear content scan (patch at most 64 KB, strings at most 5,000 characters, then linear rules; bidi overrides and invisible characters refused); API clients always validated as AI (`assisted_by: "cloud"`); AI site patches limited to announcement, seo, home and pages, AI links to store paths and the business's own domains; image URLs looked up in the media library by value; telemetry needs an idempotency key, has its own rate-limit bucket, one multi-row upsert, and the new people-only scope `platform:write` (never granted to credentials).
- On-device fit (Sedra-Apple, iOS 27.2: 4,096-token context): generation targets are small per-task schemas (`site` layout plan, one `section_type`, `campaign_overlay`, `copy` = hero and announcement) with `approx_tokens` (each at most about 1,500), English only; device tools return `max_tool_calls_per_session: 5`; telemetry adds `input_tokens`, `output_tokens` and `unavailable_reason`.

## Unreleased (order preparation states, lane D8b)

- New capabilities `orders.accept`, `orders.prepare` and `orders.ready` (app invoke, Agent API, MCP `orders_accept`, `orders_prepare`, `orders_ready`): placed -> accepted -> preparing -> ready (`ready_for` pickup or dispatch). Operator role like fulfilment, vendor-aware (vendor seats move only their own share), idempotency key, dry_run, audit; one timestamp per step; who did it is in the audit log and in `history[]` (metadata, which shoppers can read, holds no user, API client or vendor ids; vendor entries are keyed by the opaque share id). Stored as `metadata.sedra_preparation` on the order with one conditional UPDATE (no skipped or repeated steps under concurrency; other metadata keys kept); the Medusa order status is unchanged.
- Order metadata writers set only their own key (`setOrderMetadataKey`, one `jsonb_set` UPDATE): `orders.note.update` (note), `orders.cancel` (cancel_reason), the order.placed delivery snapshot (sedra_delivery, once only) and the building contribution marker. Before, each wrote the whole metadata back and could wipe a concurrent change.
- Fulfilment implies ready: fulfilment, shipment and delivered stay valid from any step. Cancel and "reject at accept" stay `orders.cancel` with a reason.
- Additive: `orders.get` and `orders.list` return `preparation_status` and `preparation`; `history[]` adds accepted, preparing and ready; `orders.list` filters by `preparation_status`. My Account orders add `preparation_status` and `preparation` (no actor). The storefront order page shows the store's step in EN and AR.
- Event `foulad.order.preparation_changed` for later notification hooks; no push is sent (Core has no fulfilment push today).
- MCP tools baseline records the three new tools and the new `orders_list.preparation_status` argument (additions only). Contract: `docs/contracts/order-preparation-states.md`.
## Unreleased (bulk stock update, lane D8a)

- New capability `inventory.levels.bulk_set` (operator, `inventory:write`, vendor-aware, MCP `inventory_levels_bulk_set`): up to 500 rows by `variant_id` or `sku`, absolute `stocked_quantity` or relative `adjust_by`, at a given location or the business's default stock location. `dry_run` previews before/after/errors per row. All or nothing: one invalid row (`variant_not_found`, `below_reserved`, `negative_stock`, `duplicate_row`, ...) means nothing is written (`bulk_rows_invalid`); valid batches are written in one workflow run under a per-business lock. One audit row per batch with counts.
- New capability `inventory.levels.export` (viewer, MCP `inventory_levels_export`): stock levels as CSV.
- Sedra app: `POST /sedra/app/businesses/{t}/inventory/import` (CSV preview, then apply with the `preview_token`; idempotent) and `GET /sedra/app/businesses/{t}/inventory/export` (CSV file, UTF-8 with BOM, formula-guarded cells). Contract: `docs/contracts/inventory-bulk-update.md`.
- Review fixes: an apply claims its idempotency key (and so an import preview token) under the business lock before planning, so concurrent applies write once (`already_applied`); planning and writing hold the engine's inventory-item locks; `below_reserved` refuses only lowering stock below reserved; CSV header capped at 100 columns and not-well-formed text refused; a viewer is refused even when no CSV row parses.

## Unreleased (merchant expenses, lane D8c)

- Merchants record business expenses: `finance.expenses.create`, `.update`, `.delete` (soft), `.list`, `.get` and `.summary`, and app routes under `/sedra/app/businesses/{t}/finance/expenses`. The fields are date, amount in the business currency (BHD 3 decimals, exact sums), a fixed category, payment method, supplier, description and a receipt (reuses the private payment attachments).
- Every change is kept in the expense history with from/to values. `if_revision` refuses stale edits (409 `revision_conflict`).
- New business permission `expenses.record` (default managers and owners). AI and integration writes are proposals that run as the approving person, like `payments.record`. Reads need manager role.
- The sales report (`finance.sales_report`, `GET …/reports/sales`) and `reports.business_overview` add `expenses_total` and `net_before_tax` per currency (same currency only) and an `expenses` block for managers and owners. Existing fields are unchanged.
- New tables `foulad_expense` and `foulad_expense_event` (merchant payments module; generated migration).
- Contract: `docs/contracts/merchant-expenses.md`.

## Unreleased (Theme Store v1, part 1: theme manifests and the layered site resolver)

- Themes are now repo data: `apps/backend/src/lib/foulad/themes/manifests/<id>/<version>.json`, Zod-validated at boot and in CI (`themes/manifest.ts`). The seven existing themes (retail, services, salon, boutique, cafe, noir, hybrid) are version 1 manifests with identical values; `THEMES`, `GET /sedra/app/themes` and `website.schema` return byte-identical theme objects (golden test against the pre-manifest output).
- Layered site resolver `resolveSite(published, overlay | null)` (`themes/resolver.ts`): theme manifest, then the merchant's SiteConfig, then a campaign overlay slot. `publicSite` (`GET /store/sedra/site`) passes `null` for now, so the store response is unchanged. With an overlay record it adds `campaign` (only while scheduled or active and inside its window, checked at read time; an accent that cannot reach AA contrast is dropped). The overlay never writes to the draft, the published config or the versions.
- Storefront: the same layering on the render side (`src/theme.ts`, `resolveRender`), with manifest variants mapped to body classes (`v-<slot>-<value>`; none for legacy themes). Golden test: the home page of all seven legacy themes renders byte-identically in EN and AR (`test/theme-golden.test.mjs`).
- Contract test: `website.schema` still decodes under the Sedra-Apple Builds 12-15 rules (required fields, names and integer `version`).

## Unreleased (VAT by registration status, release 2 of 2: tax provider switch)

- Migration script `switch-bahrain-tax-region-to-sedra-vat` switches the Bahrain tax region from `tp_system` to `tp_sedra_vat` (registered by release 1). From then on every business's carts carry no VAT until its owner records a VAT registration; registered businesses keep 10 % on top. Idempotent; a failed switch throws so the script is retried. Tax lines on placed orders are not touched.
- Open Bahrain carts (not completed, with a shipping address, no live payment session) are recalculated with a payment collection refresh right after the switch, and a business's open carts in the background after its owner changes the registration (after the write and the audit), at most 200 per change, logging counts only (`[sedra] vat_open_carts_recalculated`). Carts with a live payment session keep the amount the shopper is paying.
- `charges_vat` answers true when the tax region can't be read.
- Settings writers (checkout policy, offline payment methods, team permissions, plan, platform admin business edits and conversion) write only their own keys (`writeTenantSettingKeys`), so none can revert a recorded VAT registration.
- `ensurePlatformBase` creates a missing Bahrain region on `tp_sedra_vat` and never changes an existing region's provider, so a manual revert sticks.
- Rollback runbook (docs/deployment.md, docs/runbook.md): before rolling code back past this release, set the region back to `tp_system`.

## Unreleased (VAT by registration status, release 1 of 2)

- Owner directive 2026-12-01: VAT follows the business's actual VAT registration and is never turned on automatically. Shipped in two releases so no serving build ever meets a tax provider it does not know.
- This release: each business has `settings.vat = { registered, number }` (default not registered). Owners record it with `GET/POST /sedra/app/businesses/{t}/vat` (owner only; registering needs the 15-digit NBR number; the write touches only `settings.vat`, atomically; the audit keeps `{ registered, number_set }`, never the number). `checkout.settings.get` returns `vat`; `GET /store/sedra/tenant` adds `vat_registered` and `charges_vat`.
- The Sedra VAT tax provider `tp_sedra_vat` is registered (VAT only for lines of registered businesses: items by the product's business, shipping by the storefront's business; a failed lookup adds no VAT and logs `[sedra] vat_lookup_failed` with line counts). The Bahrain tax region stays on `tp_system`: VAT is charged exactly as before, and a recorded registration has no effect until release 2 switches the region.
- Storefront: the VAT line shows only when the cart or order carries VAT (`tax_total > 0`); the cart note mentions VAT only when the business is charged VAT (`charges_vat`).
- Fix (launch-blocking, QA journey): storefront totals did not add up. Cart and checkout showed the tax-inclusive `item_total` as Subtotal and then added VAT again; the confirmation page showed `subtotal` (which includes shipping) and then added shipping and VAT again. The totals now show `item_subtotal`, `discount_subtotal`, `shipping_subtotal` and `tax_total` (pre-tax lines plus VAT), which always add up to `total`.

## Unreleased (shopper phone OTP, lane PH1)

- Shopper phone sign-in through Core (ADR 0018): `GET/POST /sedra/customer/auth/phone/{config,start,verify}` and the web page `sedra.one/account/signin/phone` (the only page with scripts, nonce CSP).
- Core sends the SMS with Identity Toolkit (server key in `X-Goog-Api-Key`) after:
  - atomic Postgres limits: one global daily and monthly budget (default 10 and 300), per number, per verified IP or one shared unattributed bucket, a resend cooldown, and a sliding burst circuit breaker counting confirmed sends only;
  - its own reCAPTCHA Enterprise assessment.
- Numbers from BH, SA, AE, KW, QA and OM only. SMS in Arabic or English. App Check required (web and iOS app ids).
- Production SMS stays off: it needs `SEDRA_PHONE_PRODUCTION=1`, the server and reCAPTCHA keys, and the platform admin's activation (`/admin/sedra/shopper-phone`, default off).
- The verified number (E.164) is the phone identity.
  - Linking only from a strong, recent signed-in session (#77's gate), with no merge (`phone_in_use`).
  - A dormant number (90 days) never enters an existing account; only a new account is offered.
- Phone sessions use the step-up and visibility rules of shopper account linking (#77, `lib/foulad/step-up.ts`): they see only data created since they signed in, and account changes and links answer 403 `step_up_required` until the shopper signs in with an email code, Google or Apple.
- Linking a number (`POST /sedra/customer/auth/phone/verify` with `link: true`) needs that strong, recent sign-in.
- `POST /sedra/customer/account/sign-in-methods` links a phone token only for the fictional test range; real numbers go through Core.
- `POST /sedra/customer/auth/id-token` no longer accepts phone tokens for real numbers (`phone_flow_required`).
- New table `foulad_sms_counter` (onboarding module migration).
- Security review fixes: production also needs Core's proof that no public client key can call Identity Toolkit (probe with an empty request, hourly, shown in the admin view) and no merchant phone flow sending from the client; per-number limits are reserved only after reCAPTCHA passes; every reCAPTCHA assessment counts (per day, month, IP and unattributed bucket, never given back); orphaned phone methods are repaired; test numbers must be listed in `FIREBASE_TEST_PHONE_NUMBERS`.

## 2026-11-30 (MCP gateway: immediate refresh and revocation)

- Fix: after #88 the first token refresh following a code exchange could fail with "Invalid refresh token" (acceptance M6), and a revocation could take up to a minute to apply (M7). Workers KV caches reads per location for 60 s and a read right after a write can keep the old value; #88's grant guard read the grant right after the OAuth library wrote it. The guard is removed. The library's grant and token records are now kept strongly consistent in one Durable Object per connection (read first, written first), so a refresh works right after the exchange and a revocation applies to the very next request.
- MCP `initialize` and `tools/list` re-check the credential with Sedra: a connection disconnected in the Sedra app is refused at once (401).
- A grant the library deletes (replayed code, revoked refresh token) releases its Sedra connection from that Durable Object, including grants issued before this change; a 404 from Core is not retried.
- Token validation and abuse controls (foulad/docs/security-standards.md): exact token shapes and signed grant user ids are checked before any lookup, so made-up tokens cost no storage request; tokens issued before keep working through a registry of existing grants; known connections are limited per connection only (existing `RATE_LIMITER` and `AUTH_RATE_LIMITER`: 120 MCP requests and 10 token-endpoint calls a minute), never per address. Lookups that find nothing are limited per connection (10 a minute), so made-up grants under a known connection id cannot throttle the real client. Security log events and daily usage alerts at 50 % and 80 % of the Durable Object, KV read and KV write allowances (signed notice to Core: `POST /sedra/agent/gateway/usage-alert`, platform administrators notified).

## 2026-11-30 (MCP consent: repeated Allow, pending connections, replace by default)

- Fix: a second tap on Allow (or a browser re-submit) no longer shows "Your session expired". The same browser session gets the first approval's outcome again (same code, no second connection) within 60 seconds; other browsers, a wrong CSRF token or a changed login binding still get `expired`.
- After Allow, web assistants see a "Connected, returning to <app>" page that continues to the registered redirect URI (meta refresh and a button, no script). Loopback and app-scheme redirects keep the direct 302.
- Core creates consent connections as pending (`activate_on_exchange`); the gateway activates them at the OAuth code exchange (`POST /sedra/agent/connect/activate`). A pending credential authenticates nowhere; one never exchanged expires after 12 minutes (job `sedra-expire-pending-ai-connections`, audited `ai.connections.pending_expired`).
- One authorization request, one connection: `idempotency_key` on `POST /sedra/app/ai/authorizations`.
- Connecting the same app again: the consent page offers "Replace the existing connection" (pre-selected) or "Add another connection" (en/ar) and always sends it (`connection_mode`); replace takes effect when the new connection activates. Core treats a request without `connection_mode` as `add` (unchanged for older callers). Deploy Core first, then the gateway.
- A grant the OAuth library deletes on its own (replayed code, revoked refresh token) releases its Sedra connection (`POST /sedra/agent/connect/release`, signed by the gateway), so no credential is left active and orphaned.
- Activation is a compare-and-set, rate-limited per credential and per signed caller IP.
- Connections list: additive `lifecycle`, `access_detail`, `permissions` (en/ar), `group_key`, `authorized_by_me`, `metadata_host`; existing keys and status values unchanged. Pending OAuth approvals are left out until the apps can show them (APL-182).

## 2026-11-30 (MCP sign-in and consent pages)

- Sign-in and consent pages in English and Arabic (`dir="rtl"`, Tajawal), from `?lang=`, the assistant's `ui_locales` or `Accept-Language`.
- Google and Apple buttons in the page language with the same size and shape; the CSP lists the locale's Apple script (`en_US` or `ar_SA`) and, on those pages only, `font-src data:` for Apple's button typeface.
- Read only switches the write permissions off on the page (CSS only); the gateway drops write scopes under read only and Core intersects again.
- Permissions grouped by category with plain-language descriptions; scope ids under "Technical details".
- Error pages explain the cause and show a random reference that is logged with the reason.
- Fix: unticking every permission on the consent page no longer grants the whole access level. The gateway asks again, and Core refuses a consent request (`intersect_scopes`) without scopes, and an empty list from any caller, with `no_scopes`.

## foulad-v0.1.0 (2026-11-28)

First deployed foundation on Medusa 2.23.1.

- Tenancy, agent governance (audit, approvals, idempotency, job heartbeats), devices, sandbox payments
- 35 governed capabilities; REST Agent API + generated OpenAPI 3.1
- Remote MCP gateway (Cloudflare Workers, OAuth 2.1)
- Multi-brand storefront foundation (EN/AR, BHD), two demo brands
- Sedra admin page (businesses, approvals, AI credentials, audit)
- Railway (Amsterdam) deployment with caps, encrypted R2 backups, observability dashboard
- Test suites: unit 21, integration 4, acceptance 48, MCP 5, OAuth 3, storefront 8

## 2026-11-28 (authentication and naming)

- Removed the unreleased Foulad ID auth provider and `FOULAD_ID_*` variables; centralized identity is postponed. Authentication per surface is documented in `docs/identity.md`.
- App sign-in now goes through a pluggable identity-provider registry; `GET /sedra/app/auth/providers` lists enabled methods.
- Public API paths now use `/sedra/...` and `/store/sedra/...`; `/foulad/...` paths remain as aliases (no client break).
- Sandbox payment provider available as `pp_sedra_sandbox`; the legacy `pp_foulad-sandbox_foulad-sandbox` stays enabled for existing data.
- MCP OAuth scope is now `sedra`.

## 2026-11-28 (platform admin in the app)

- Super-admin app routes for platform administration (documented in the private repository `sfoulad/sedra-internal-contracts`).
- `reports.sales_summary` adds `refunded` and `net_revenue`.
- Legacy `/foulad/*` responses carry `Deprecation` and `Link: rel="successor-version"` headers; usage is counted (overview `legacy_api_usage`) and logged (`[sedra-legacy]`).
- Upstream licence: `/LICENSE` and `/ENTERPRISE-LICENSE.md` kept unmodified and checksum-verified in CI; `foulad/NOTICE` added and shipped in the backend image.
- Public website sedra.one published (apex + www redirect).

## 2026-11-30 (grouped notifications, CORE-105)

- Notifications carry `severity` (info, warning, critical), `requires_action` and `action_resolved_at`. These are derived from the type in `notifyUsers`. Resolving an approval, a credential consent, a verification review or information request, or a seller application clears `requires_action`.
- Every inbox item and push carries `tenant_id`, `target {kind, id}` and `data.sender {key, display_name, role, avatar_ref}`. Pushes add `aps["thread-id"]` = `<tenant_id|account>.<specialist|general>`. A flat `data.display_name` is never sent.
- New `POST /sedra/app/notifications/unread`. Read and unread also accept the filters `tenant_id`, `specialist` and `before`, scoped to the caller. New `GET /sedra/app/notifications/summary?group_by=specialist|tenant`. The list adds the filters `requires_action`, `tenant_id` and `specialist`.
- Contract: `docs/notifications.md`. All changes are additive, so Build 12 and Build 13 are unaffected.
