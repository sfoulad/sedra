/**
 * Hand-authored facts of the production capability registry (docs/capability-matrix.md).
 *
 * Everything that code can answer (defaults, jobs, modules, entitlements, providers, routes) is NOT written here: it is
 * read from the code by production-registry.ts. This file holds only what code cannot say: who changes a switch, what must be
 * true before it is switched on, which external party a credential comes from, and the information preserved from the
 * retired draft PR #203 that is safe in a public repository (owner decisions, general limitations). The dated production snapshot
 * and the owner action list are held privately (sedra-internal-contracts).
 * production-registry.unit.spec.ts fails when this file and the code disagree (an environment variable in the code
 * that is not classified here, a classified one that no longer exists, a job without a gate note).
 */

export type EnvKind =
  | "kill_switch" // on unless set; setting it turns a shipped feature off
  | "activation" // off unless set; setting it turns something on
  | "credential" // a key, token or password issued by an external party
  | "secret" // a Sedra-generated signing or encryption secret
  | "config" // a URL, identifier or tuning value
  | "runtime" // set by the platform or the tooling, not by an operator
  | "script" // read by an operator script only
  | "ignored" // still named in code but no longer read

export type EnvInfo = {
  area: string
  kind: EnvKind
  /** Who can change it. "owner" = whoever holds the Railway project (variable on sedra-backend, takes effect on redeploy). */
  who: string
  /** What the variable does, and what must be true before it is set. */
  note: string
}

const OWNER = "owner (Railway variable, redeploy)"
const e = (area: string, kind: EnvKind, note: string, who = OWNER): EnvInfo => ({ area, kind, who, note })

/** Names the scan finds that are not environment variables (constants that happen to start with SEDRA_). */
export const NOT_ENV: Record<string, string> = {
  SEDRA_BASE: "theme colour constant",
  SEDRA_CATEGORY: "helpdesk triage table constant",
  SEDRA_JOINED_TEXT: "helpdesk message constant",
  SEDRA_MARKETPLACE_URL: "constant, https://market.sedra.one",
  SEDRA_POLICY_RESOURCES: "RBAC policy resource list constant",
  SEDRA_PRESETS: "theme preset table constant",
  SEDRA_SUPPORT_NAME: "helpdesk sender name constant",
  SEDRA_TAX_PROVIDER_ID: "tax provider id constant (tp_sedra_vat)",
  SEDRA_THEME_ID: "theme id constant",
}

export const ENV: Record<string, EnvInfo> = {
  // Release kill switches (feature-flags.ts)
  SEDRA_DISABLE_BUSINESS_WORKSPACE: e("Workspace and AI", "kill_switch", "Emergency kill switch for Business Workspace (memory capabilities, memory scopes, housekeeping job)."),
  SEDRA_DISABLE_LIVING_OFFICE: e("Workspace and AI", "kill_switch", "Emergency kill switch for Living Office (office capabilities, commerce-event subscriber, lifecycle job). Served only while the automatic platform build gate passes."),
  SEDRA_DISABLE_CAMPAIGNS: e("Campaigns", "kill_switch", "Emergency kill switch for Commerce Calendar and campaigns (capabilities, routes, storefront overlay, jobs)."),
  SEDRA_DISABLE_LIVING_WORKFORCE: e("Workspace and AI", "kill_switch", "Emergency kill switch for the Living Workforce engine. Each skill still runs only after a manager of the business enables it."),
  SEDRA_DISABLE_ERP_SYNC: e("Accounting (ERP)", "kill_switch", "Emergency kill switch for the Core to ERP financial event outbox and the accounting.* capabilities."),
  SEDRA_DISABLE_POLICY_GATE: e("Workspace and AI", "kill_switch", "Emergency kill switch for the business policy enforcement gate (assistants' promotions.create and catalog.prices.bulk_update are no longer checked against active business policies). On by default; the gate acts only where an applicable active policy exists. A single business is switched out by a platform administrator (POST /sedra/app/admin/policy-gate)."),
  SEDRA_DISABLE_ERP_AUTO_PROVISION: e("Accounting (ERP)", "kill_switch", "Always wins over SEDRA_ERP_REAL_MERCHANT_ACTIVATION: no new ledger is started for a real merchant."),
  SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP: e("Payments", "kill_switch", "Emergency kill switch of the payment capture recovery sweep: wins over SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED, also between two attempts of a running sweep."),
  SEDRA_DISABLE_SCHEDULED_JOBS: e("Platform", "kill_switch", "Test-only: makes the scheduler's calls a no-op. A production runtime ignores it, so it can never switch the real schedule off."),

  // Accounting and ERP activation
  SEDRA_ERP_REAL_MERCHANT_ACTIVATION: e("Accounting (ERP)", "activation", "Approval gate for new ledgers of real merchants. Needs the owner's approval of the ERP architecture; test businesses and existing ledgers are not affected."),
  SEDRA_ERP_EXPENSE_EMITTER: e("Accounting (ERP)", "activation", "Sends expense events to the ERP. Needs erp_sync on, a configured gateway, a ready ledger and the confirmed wire contract."),
  SEDRA_ERP_PROCUREMENT: e("Accounting (ERP)", "activation", "Releases purchase orders and goods receipts (purchase_order.create, opened, updated, cancelled, received) to accounting. While off they are recorded but held, never sent. A supplier bill that names an order is held with them. Turning it on does not release what is already held: a person releases held rows through accounting.release_held (allowlist names erp_procurement_unconfirmed and this flag is on), in dependency order, all or none. While a dependency is still held, new order events that wait for it are refused (409 purchase_order_dependency_held). Leave off until ERP confirms the procurement wire deployed on issue 39."),
  SEDRA_ERP_VAT_PAYMENT_EMITTER: e("Accounting (ERP)", "activation", "Allows recording a VAT payment or refund (finance.vat.record_payment, vat.payment_recorded). Fail closed: unset refuses the capability (409 vat_payment_disabled), its preview and the emit. Needs erp_sync on and a ready ledger; held while the VAT compliance hold stands."),
  SEDRA_ERP_BANK_ALLOCATION: e("Accounting (ERP)", "activation", "Allows matching bank statement lines to ledger items (finance.bank.allocate, finance.bank.allocation.correct, finance.bank.allocation.reverse, bank.allocated, bank.allocation_corrected, bank.allocation_reversed) and shows its two reads. Fail closed: unset refuses the three writes, their previews and the emit (409 bank_allocation_disabled) and the reads answer available false. Needs erp_sync on and a ready ledger. Leave off until the ERP engine has the matching Company switch on and the recorded-exchange test (sedra-erp #124) has passed on synthetic businesses."),
  SEDRA_ERP_LINE_TAX_CLASS: e("Accounting (ERP)", "activation", "Adds the original per-line tax_class and rate (from the order's persisted tax lines) to order.invoiced lines. Held until ERP confirms the two optional line fields; leave off until then."),
  SEDRA_ERP_INVENTORY_EMITTER: e("Accounting (ERP)", "activation", "Inventory movement ledger and its ERP events. Needs erp_sync on and a ledger; the wire event types are provisional until the gateway confirms them."),
  SEDRA_ERP_DEPOSIT_PROVIDER: e("Accounting (ERP)", "activation", "Fail-closed gate of the advance-contract fields on deposit.received: provider (credimax, benefit, tap; routes the receipt to PSP Clearing in ERP), psp_fee when the gateway exposes it, and the booking order_id. Off: the deposit event is byte-identical to before. Enable only after ERP #125 (booking advances) is deployed and compatibility is verified; an older ERP refuses the unknown fields (422)."),
  SEDRA_ERP_STANDALONE_REFUND: e("Accounting (ERP)", "activation", "Fail-closed gate of standalone payment.refunded (invoice_ref + tax_lines without external_refund). Off: such refunds are held (erp_not_deployed), never sent. Turn on only after ERP has merged and deployed the pair-only change."),
  SEDRA_ERP_RELEASE_HELD_ALLOWLIST: e("Accounting (ERP)", "activation", "Fail-closed allowlist of accounting.release_held: maps each hold reason to the event types that may be released, as reason:type|type;reason:type. Unset or empty releases nothing and refuses every call, preview included. Entries outside the code catalogue are dropped. Emitter flags (SEDRA_ERP_STANDALONE_REFUND, SEDRA_ERP_INVENTORY_EMITTER, SEDRA_ERP_PROCUREMENT) must also be on for their rows. Leave unset until the owner approves a specific release."),
  SEDRA_HELD_REFUND_RECONCILE_ENABLED: e("Accounting (ERP)", "activation", "Allows a person to record a held, never releasable confirmed external refund as reconciled in accounting (accounting.reconcile_held_refund). Fail closed: unset refuses the capability and its preview. Bookkeeping only: nothing is sent, released or posted. Listing and the hold audit are always on."),
  SEDRA_ACCOUNTING_SETUP_WRITES: e("Accounting (ERP)", "activation", "Allows writes of the accounting setup (financial year start, books start date). Reads are always on."),
  SEDRA_TAX_REGISTRATION_HISTORY: e("Tax (VAT)", "activation", "Appends a tax registration history entry whenever a business's VAT registration changes."),
  SEDRA_ERP_MIGRATION_CONFIRMED: e("Accounting (ERP)", "activation", "Temporary fail-closed attestation of the ERP migration state; can never override an ERP answer."),
  SEDRA_ERP_BUSINESS_PARTY: e("Accounting (ERP)", "ignored", "Documented in a code comment only; not read."),
  SEDRA_ERP_EXPENSE_HOLD_CODES: e("Accounting (ERP)", "config", "Extra gateway error codes that hold an expense instead of failing it."),
  SEDRA_ERP_GATEWAY_URL: e("Accounting (ERP)", "config", "ERP gateway base URL (https only). With the key id and signing secret it is the gateway configuration; unset means nothing is sent and outbox rows wait."),
  SEDRA_ERP_KEY_ID: e("Accounting (ERP)", "credential", "ERP gateway key id."),
  SEDRA_ERP_SIGNING_SECRET: e("Accounting (ERP)", "credential", "ERP gateway request signing secret."),
  SEDRA_ERP_MAX_LEDGERS: e("Accounting (ERP)", "config", "Provisioning ceiling: ledgers."),
  SEDRA_ERP_MAX_CONCURRENT: e("Accounting (ERP)", "config", "Provisioning ceiling: concurrent starts."),
  SEDRA_ERP_STARTS_PER_HOUR: e("Accounting (ERP)", "config", "Provisioning ceiling: starts per hour."),
  SEDRA_ERP_STARTS_PER_PASS: e("Accounting (ERP)", "config", "Provisioning ceiling: starts per job pass."),
  SEDRA_ERP_BACKFILL_PER_PASS: e("Accounting (ERP)", "config", "Backfill rows per job pass."),

  // Access and people
  SEDRA_ACT_AS_ENABLED: e("Platform administration", "activation", "Act as Business for platform admins (owner decision 2026-12-09). Any value other than 1/true/on/yes is off."),
  SEDRA_OWNER_ACTOR_IDS: e("Workspace and AI", "config", "Actor ids allowed to use the owner-only native AI controls. Unset: every owner-only call is refused."),
  SEDRA_QA_AUTH_SECRET_SHA256: e("QA and test isolation", "secret", "SHA-256 of the QA sign-in secret; QA identities are reserved test addresses only."),
  FOULAD_DEV_AUTH_SECRET: e("QA and test isolation", "secret", "Developer sign-in secret, restricted to reserved test addresses, never platform admin, test businesses only. Remove to switch developer sign-in off."),
  FOULAD_SUPERADMIN_EMAILS: e("Platform administration", "config", "Super-admin login emails (Apple or Google account addresses)."),
  FOULAD_ADMIN_EMAIL: e("Platform administration", "script", "Seed/bootstrap admin email."),
  FOULAD_ADMIN_PASSWORD: e("Platform administration", "script", "Seed/bootstrap admin password."),
  FOULAD_DEMO_MERCHANT_PASSWORD: e("Platform administration", "script", "Demo seed merchant password."),
  FOULAD_SEED_OUTPUT: e("Platform administration", "script", "Seed output path."),

  // Customer authentication and phone
  SEDRA_CUSTOMER_AUTH_V2: e("Customer authentication", "activation", "Customer authentication v2 (ADR 0019): sign-in required, guest checkout prohibited. On by default; 1 or unset = everywhere, qa = test businesses only, anything else = off (development and tests only)."),
  SEDRA_SIGN_IN_REQUIRED_DEFAULT: e("Customer authentication", "activation", "Pre-v2 only: platform default for businesses that made no guest-checkout choice. Ignored while v2 is on."),
  SEDRA_STOREFRONT_IP_SECRET: e("Customer authentication", "secret", "32+ character secret that signs the shopper IP the storefront Workers forward. Needed for shopper phone production and the email-code IP limits; set it on Railway and on every storefront Worker."),
  SEDRA_TRUSTED_IP_HEADER: e("Customer authentication", "config", "A proxy header trusted for the client IP (for example x-real-ip). Unset: not trusted."),
  CUSTOMER_PHONE_SIGNIN: e("Customer authentication", "activation", "Enables shopper phone sign-in (1). Needs FIREBASE_PROJECT_ID."),
  SEDRA_PHONE_VERIFICATION: e("Customer authentication", "activation", "Enables merchant phone verification through Firebase (1). Real SMS also needs SEDRA_PHONE_PRODUCTION and the platform SMS activation."),
  SEDRA_PHONE_PRODUCTION: e("Customer authentication", "activation", "Project-level confirmation that real SMS may be sent (Blaze plan and a real-device test done). Together with the platform setting shopper_phone_sms.sms_enabled and the key lockdown."),
  SEDRA_PHONE_APP_CHECK: e("Customer authentication", "config", "App Check mode for the phone flow."),
  SEDRA_PHONE_RECAPTCHA_SITE_KEY: e("Customer authentication", "credential", "Web reCAPTCHA site key for the phone flow."),
  SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY: e("Customer authentication", "credential", "iOS reCAPTCHA site key for the phone flow."),
  SEDRA_PHONE_RECAPTCHA_ANDROID_SITE_KEY: e("Customer authentication", "credential", "Android reCAPTCHA site key for the phone flow."),
  SEDRA_PHONE_RECAPTCHA_HOSTNAMES: e("Customer authentication", "config", "Hostnames accepted for reCAPTCHA."),
  SEDRA_BUSINESS_EMAIL_OTP: e("Customer authentication", "activation", "Business contact email one-time codes (must be exactly 1)."),
  SEDRA_BUSINESS_PHONE_OTP: e("Customer authentication", "activation", "Business contact phone one-time codes (must be exactly 1); also needs the merchant phone flow (SEDRA_PHONE_VERIFICATION)."),
  SEDRA_ACCOUNT_URL: e("Customer authentication", "config", "Shopper account page URL; default https://sedra.one/account."),
  SEDRA_GOOGLE_WEB_CLIENT_ID: e("Customer authentication", "config", "Google web client id accepted for app sign-in."),
  CUSTOMER_GOOGLE_CLIENT_ID: e("Customer authentication", "credential", "Shopper Google sign-in client id (Google Cloud console). With the secret and GOOGLE_AUDIENCES it makes Google sign-in production-ready; no separate switch."),
  CUSTOMER_GOOGLE_CLIENT_SECRET: e("Customer authentication", "credential", "Shopper Google sign-in client secret."),
  CUSTOMER_APPLE_SERVICES_ID: e("Customer authentication", "credential", "Shopper Sign in with Apple services id; must be listed in APPLE_AUDIENCES. No separate switch."),
  CUSTOMER_APPLE_KEY_ID: e("Customer authentication", "credential", "Sign in with Apple key id."),
  CUSTOMER_APPLE_PRIVATE_KEY: e("Customer authentication", "credential", "Sign in with Apple private key (.p8)."),
  APPLE_AUDIENCES: e("Customer authentication", "config", "Apple sign-in audiences (bundle ids and services ids)."),
  APPLE_TEAM_ID: e("Customer authentication", "credential", "Apple developer team id."),
  GOOGLE_AUDIENCES: e("Customer authentication", "config", "Google ID-token audiences (iOS and web client ids)."),
  GOOGLE_WEB_AUDIENCES: e("Customer authentication", "config", "Extra Google web client ids accepted only with the raw nonce."),
  FIREBASE_PROJECT_ID: e("Customer authentication", "credential", "Firebase project (audience pin for phone tokens)."),
  FIREBASE_PROJECT_NUMBER: e("Customer authentication", "config", "Firebase project number."),
  FIREBASE_AUTH_SERVER_API_KEY: e("Customer authentication", "credential", "Server key for Firebase phone verification."),
  FIREBASE_IOS_API_KEY: e("Customer authentication", "credential", "iOS Firebase API key."),
  FIREBASE_WEB_API_KEY: e("Customer authentication", "config", "Public Firebase web config."),
  FIREBASE_WEB_APP_ID: e("Customer authentication", "config", "Public Firebase web app id."),
  FIREBASE_PUBLIC_API_KEYS: e("Customer authentication", "config", "Public client keys checked by the key lockdown probe."),
  FIREBASE_APP_CHECK_APP_IDS: e("Customer authentication", "config", "App Check app ids."),
  FIREBASE_APP_CHECK_SITE_KEY: e("Customer authentication", "config", "App Check site key."),
  FIREBASE_TEST_PHONE_NUMBERS: e("Customer authentication", "config", "Firebase test phone numbers (non-production sign-in)."),
  APP_JWT_SECRET: e("Platform", "secret", "App session token signing secret."),
  JWT_SECRET: e("Platform", "secret", "Medusa JWT secret."),
  COOKIE_SECRET: e("Platform", "secret", "Medusa cookie secret."),
  MCP_GATEWAY_SHARED_SECRET: e("MCP and AI access", "secret", "Shared secret between the MCP gateway Worker and Core."),

  // Payments and billing
  SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED: e("Payments", "activation", "Runs the payment capture recovery sweep (every 10 minutes; 1/true/on/yes). Off by default. SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP stops it whatever this says."),
  SEDRA_LIVE_PAYMENTS_ENABLED: e("Payments", "activation", "Platform switch for live gateway charges (must be exactly 1). Also needs the business on SEDRA_LIVE_PAYMENTS_BUSINESSES, a valid SEDRA_LIVE_PAYMENT_MAX, platform-admin account activation, BHD only, and a gateway that is verified."),
  SEDRA_LIVE_PAYMENTS_BUSINESSES: e("Payments", "config", "Comma-separated tenant ids allowed live charges (handles never match)."),
  SEDRA_LIVE_PAYMENT_MAX: e("Payments", "config", "Per-charge cap in BHD; unset refuses every live charge."),
  SEDRA_PAYOUTS_ENABLED: e("Payments", "activation", "Vendor payout recording (must be exactly 1). Owner decision 2026-11-29: off."),
  SEDRA_BILLING_APPLE_ENABLED: e("Platform billing", "activation", "Provisioning switch for Apple In-App Purchase pricing (must be true). Apple production purchases stay refused while charging is off."),
  SEDRA_BILLING_TAP_MODE: e("Platform billing", "config", "Tap subscription billing mode: sandbox or live. Live is refused by the charging guard while SUBSCRIPTION_CHARGING_LIVE is false."),
  SEDRA_BILLING_TAP_SECRET_KEY: e("Platform billing", "credential", "Tap secret key for subscription billing (sk_test_ or sk_live_)."),
  SEDRA_BILLING_TAX_RATE: e("Platform billing", "config", "VAT rate applied to Sedra subscription invoices."),
  TAP_API_URL: e("Payments", "config", "Tap API base URL override."),
  BENEFIT_LIVE_HOST: e("Payments", "config", "BENEFIT live gateway host."),
  BENEFIT_SANDBOX_HOST: e("Payments", "config", "BENEFIT test gateway host."),
  CREDIMAX_API_BASE: e("Payments", "config", "CrediMax gateway base override."),
  CREDIMAX_API_VERSION: e("Payments", "config", "CrediMax API version."),

  // Email, notifications
  SEDRA_EMAIL_PROVIDER: e("Email", "config", "cloudflare, resend or none. Unset: Resend when RESEND_API_KEY and SEDRA_EMAIL_FROM are set, otherwise no provider."),
  SEDRA_EMAIL_FROM: e("Email", "config", "Sender address on an onboarded sending domain."),
  RESEND_API_KEY: e("Email", "credential", "Resend API key."),
  CLOUDFLARE_EMAIL_ACCOUNT_ID: e("Email", "config", "Cloudflare Email Service account id."),
  CLOUDFLARE_EMAIL_API_TOKEN: e("Email", "credential", "Cloudflare Email Service API token."),
  SEDRA_EMAIL_MONTHLY_BUDGET: e("Email", "config", "Platform monthly email budget."),
  SEDRA_EMAIL_TENANT_MONTHLY_BUDGET: e("Email", "config", "Per-business monthly email budget."),
  SEDRA_EMAIL_DAILY_BUDGET: e("Email", "config", "Daily email budget."),
  SEDRA_EMAIL_APP_DAILY_BUDGET: e("Email", "config", "Daily app email budget."),
  SEDRA_EMAIL_IP_DAILY_LIMIT: e("Email", "config", "Daily email sign-in code limit per IP."),
  SEDRA_EMAIL_BILLING_DAY: e("Email", "config", "Day of month the email budget period starts."),
  APNS_TIMEOUT_MS: e("Push notifications", "config", "Upper bound in milliseconds for one APNs delivery (default 10000). Optional."),
  APNS_BUNDLE_ID: e("Push notifications", "credential", "APNs topic (iOS bundle id). Push is on when all four APNS_* variables are set."),
  APNS_KEY_ID: e("Push notifications", "credential", "APNs key id."),
  APNS_PRIVATE_KEY: e("Push notifications", "credential", "APNs auth key (.p8)."),
  APNS_TEAM_ID: e("Push notifications", "credential", "APNs team id."),

  // AI
  SEDRA_NATIVE_AI: e("Workspace and AI", "activation", "Deploy-level kill switch for native AI; nothing runs unless it is exactly enabled. Also needs the database switch, allow-list, office activation, verified credits and ANTHROPIC_API_KEY."),
  SEDRA_CLAUDE_LIVE_CALLS: e("Workspace and AI", "activation", "In a production runtime, live Claude calls need the value owner-approved."),
  ANTHROPIC_API_KEY: e("Workspace and AI", "credential", "Claude API key (Claude Console workspace). Paid inference, reserved credits only."),
  SEDRA_APPLE_MIN_BUILD: e("Workspace and AI", "config", "Minimum Sedra-Apple build for Living Office activation (default 11)."),
  SEDRA_OFFICE_HEARTBEAT_TIMEOUT_MIN: e("Workspace and AI", "config", "Office heartbeat timeout in minutes (default 5)."),
  SEDRA_SECRETS_KEY: e("Platform", "secret", "Key that encrypts stored provider credentials."),
  SEDRA_SECRETS_KEY_ID: e("Platform", "config", "Id of the active secrets key."),
  SEDRA_SECRETS_OLD_KEYS: e("Platform", "secret", "Previous secrets keys kept for decryption during rotation."),

  // Storefront, domains, media, address
  SEDRA_SITES_WORKER: e("Storefront and domains", "config", "Name of the sites Worker."),
  SEDRA_SITES_TARGET: e("Storefront and domains", "config", "CNAME target for custom domains."),
  SEDRA_PLATFORM_ROOTS: e("Storefront and domains", "config", "Platform root domains that are never custom domains."),
  SEDRA_CUSTOM_HOSTNAME_LIMIT: e("Storefront and domains", "config", "Cloudflare for SaaS hostname ceiling."),
  CLOUDFLARE_SAAS_ZONE_ID: e("Storefront and domains", "credential", "Cloudflare zone id for custom hostnames. Without it and the token, custom domains only check ownership."),
  CLOUDFLARE_SAAS_API_TOKEN: e("Storefront and domains", "credential", "Cloudflare API token (SSL, Workers Routes, DNS edit)."),
  SEDRA_MARKETPLACE_HANDLE: e("Storefront and domains", "config", "Handle of the Sedra marketplace business."),
  SEDRA_PUBLIC_API_URL: e("Platform", "config", "Public base URL of the API."),
  FOULAD_MCP_URL: e("MCP and AI access", "config", "Public MCP gateway URL."),
  MEDUSA_BACKEND_URL: e("Platform", "config", "Medusa backend URL."),
  SEDRA_LOCAL_MEDIA: e("Media", "config", "Local development media stand-in."),
  FOULAD_MEDIA_BASE_URL: e("Media", "config", "Media public base URL."),
  MEDIA_PUBLIC_URL: e("Media", "config", "Media public URL."),
  WEBSITE_STUDIO_QA_BUSINESSES: e("Website", "config", "Website Studio allowlist of synthetic test businesses (handles or ids). Unset: off for everyone."),
  MEDIA_INGEST_URL: e("Media", "config", "Media ingest Worker URL."),
  MEDIA_INGEST_TOKEN: e("Media", "credential", "Media ingest token."),
  MEDIA_FROM: e("Media", "script", "Media host migration source."),
  MEDIA_TO: e("Media", "script", "Media host migration target."),
  CATALOG_IMAGES_AUTO: e("Media", "config", "Automatic catalog image optimisation."),
  SEDRA_CATALOG_IMAGES_APPLY: e("Media", "script", "Catalog image optimisation script: apply."),
  SEDRA_CATALOG_IMAGES_MAX: e("Media", "script", "Catalog image optimisation script: maximum."),
  SEDRA_CATALOG_IMAGES_MEASURE: e("Media", "script", "Catalog image optimisation script: measure only."),
  SEDRA_CATALOG_IMAGES_TENANTS: e("Media", "script", "Catalog image optimisation script: tenants."),
  SEDRA_BH_LOCATOR: e("Address", "activation", "Official Bahrain address locator; needs BH_LOCATOR_TOKEN (government token)."),
  BH_LOCATOR_TOKEN: e("Address", "credential", "Bahrain address locator token."),
  BH_LOCATOR_URL: e("Address", "config", "Bahrain address locator URL."),
  SEDRA_ADDRESS_SIGNING_KEY: e("Address", "secret", "Signs address resolution results."),
  SEDRA_ADDRESS_CACHE_CLEANUP: e("Address", "script", "Address cache cleanup script."),

  // Registry, onboarding, reporting, retention
  SEDRA_REGISTRY_EDGE: e("Onboarding", "kill_switch", "Edge registry lookups on when EDGE_API_KEY is set; the value disabled turns them off."),
  SEDRA_REGISTRY_BH_SIJILAT: e("Onboarding", "activation", "Direct Sijilat API mode; the value authorized switches from manual."),
  SEDRA_TEST_REGISTRY: e("Onboarding", "activation", "Fictional test registry; production must leave it off."),
  EDGE_API_KEY: e("Onboarding", "credential", "Edge registry API key (paid credits; the policy budget limits use)."),
  EDGE_API_URL: e("Onboarding", "config", "Edge registry URL."),
  SEDRA_REPORT_MAX_ORDERS: e("Reporting", "config", "Report row ceiling (default 20,000)."),
  SEDRA_REPORT_ROW_CAP: e("Reporting", "config", "Orders read per currency for a vendor seat report (default 1,000); more declares the report incomplete (null totals). Business reports aggregate in SQL and ignore it."),
  SEDRA_REPORT_PAUSE_MS: e("Reporting", "config", "Pause between report pages."),
  SEDRA_ACCOUNT_DELETION_JOB_ENABLED: e("Retention", "activation", "Opt-in for the job that finishes interrupted account deletions (foulad-complete-account-deletions). OFF unless set to 1, true, on or yes; read at every run. Does not affect a person's own deletion request or retry."),
  SEDRA_RETENTION_HOLD: e("Retention", "activation", "Pauses closures and purge platform-wide (a legal or security hold)."),
  SEDRA_PROBE_URLS: e("Platform", "config", "URLs probed by the platform health check."),
  SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK: e("Platform", "kill_switch", "Temporary. On by default: app builds that do not send X-Sedra-Currency-Reports: grouped get app_update_required for multi-currency sales, payout and comparison reports instead of a single figure. Set to false to turn the older-build handling off (those builds then get the grouped shapes, with null legacy money). Remove with the layer once the minimum supported app build sends the header."),

  // Backups, runtime
  BACKUP_ENCRYPTION_KEY: e("Platform", "secret", "Encrypts nightly backups; backups cannot be restored without it (store a copy outside Railway)."),
  BACKUP_INGEST_TOKEN: e("Platform", "credential", "Backup upload token (R2 ingest)."),
  BACKUP_INGEST_URL: e("Platform", "config", "Backup upload URL."),
  FILE_BACKUP_SOURCE_URL: e("Platform", "config", "File backup: media Worker base URL. Off unless every FILE_BACKUP_* credential and the BACKUP_* URL and key are set."),
  FILE_BACKUP_SOURCE_TOKEN: e("Platform", "credential", "File backup: read-only token of the media Worker (BACKUP_READ_TOKEN)."),
  FILE_BACKUP_INGEST_TOKEN: e("Platform", "credential", "File backup: upload token of the backup ingest Worker (FILES_INGEST_TOKEN)."),
  FILE_BACKUP_EPOCH_DAYS: e("Platform", "config", "Days before every file is uploaded again (default 7)."),
  FILE_BACKUP_LIFECYCLE_DAYS: e("Platform", "config", "File backup: expiry in days of the backup bucket's files/ lifecycle rule, set after a person added it; off without it, refused below the period plus 7."),
  DATABASE_URL: e("Platform", "runtime", "Postgres connection.", "Railway"),
  REDIS_URL: e("Platform", "runtime", "Redis connection.", "Railway"),
  DB_POOL_MAX: e("Platform", "config", "Postgres pool size per process (default 5, never below 4). Also caps concurrent per-payment refund locks at this value minus 3, so the refund workflow always has connections."),
  NODE_ENV: e("Platform", "runtime", "Runtime mode; anything but development or test counts as production.", "Railway / tooling"),
  MEDUSA_WORKER_MODE: e("Platform", "runtime", "Medusa server/worker/shared mode."),
  DOCS_CORS: e("Platform", "config", "Documentation CORS origin."),
  VITE_BACKEND_URL: e("Platform", "config", "Admin build backend URL."),
  FOULAD_BUILD_SHA: e("Platform", "runtime", "Deployed commit (build gate).", "Railway"),
  RAILWAY_DEPLOYMENT_ID: e("Platform", "runtime", "Set by Railway.", "Railway"),
  RAILWAY_GIT_COMMIT_SHA: e("Platform", "runtime", "Set by Railway.", "Railway"),
  RAILWAY_REPLICA_REGION: e("Platform", "runtime", "Set by Railway.", "Railway"),
  JEST_WORKER_ID: e("Platform", "runtime", "Set by Jest.", "tooling"),
  SEDRA_QA_POOL_FIXTURES: e("QA and test isolation", "script", "Creates the qa-pool-a fixtures (operator script)."),
  RECONCILE_APPLY: e("Platform", "script", "Reconcile script: apply."),
  RECONCILE_CURSOR: e("Platform", "script", "Reconcile script: cursor."),
  RECONCILE_TENANT_ID: e("Platform", "script", "Reconcile script: tenant."),
  SETUP_CONFIRM: e("Accounting (ERP)", "script", "Accounting setup migration script: confirm."),
  SETUP_PLAN_FILE: e("Accounting (ERP)", "script", "Accounting setup migration script: plan file."),
  SETUP_TENANT_ID: e("Accounting (ERP)", "script", "Accounting setup migration script: tenant."),
  SEDRA_CAMPAIGNS: e("Campaigns", "ignored", "Legacy enable variable; ignored since enable by default (feature-flags.ts)."),
}

/** Gate notes per scheduled job (jobs/*.ts config.name). The schedule is read from the job itself. */
export const JOB_GATES: Record<string, string> = {
  "foulad-advance-subscriptions": "Always runs; charging is refused by the charging guard while SUBSCRIPTION_CHARGING_LIVE is false.",
  "foulad-catalog-image-repair": "Always runs.",
  "foulad-complete-account-deletions": "Off by default: runs (at :07 and :37 of every hour) only when SEDRA_ACCOUNT_DELETION_JOB_ENABLED is 1, true, on or yes; otherwise it logs one line and does nothing.",
  "foulad-database-backup": "Runs when the BACKUP_* variables are set.",
  "foulad-file-backup": "Runs when the FILE_BACKUP_* variables and BACKUP_INGEST_URL and BACKUP_ENCRYPTION_KEY are set.",
  "foulad-expire-approvals": "Always runs.",
  "foulad-expire-test-approvals": "Always runs (test businesses only).",
  "foulad-retention": "Always runs; SEDRA_RETENTION_HOLD=1 pauses closures and purge.",
  "sedra-booking-holds": "Always runs.",
  "sedra-booking-reminders": "Always runs.",
  "sedra-business-workspace": "Kill switch SEDRA_DISABLE_BUSINESS_WORKSPACE.",
  "sedra-campaign-opportunities": "Kill switch SEDRA_DISABLE_CAMPAIGNS.",
  "sedra-campaigns": "Kill switch SEDRA_DISABLE_CAMPAIGNS.",
  "sedra-custom-domain-sync": "Always runs; does nothing without the Cloudflare SaaS credentials.",
  "sedra-customer-lifecycle": "Inert without an email provider.",
  "sedra-erp-outbox": "Kill switch SEDRA_DISABLE_ERP_SYNC; rows wait while the ERP gateway is not configured.",
  "sedra-erp-sweep": "Kill switch SEDRA_DISABLE_ERP_SYNC.",
  "sedra-expire-pending-ai-connections": "Always runs.",
  "sedra-living-office": "Kill switch SEDRA_DISABLE_LIVING_OFFICE; per-business activation.",
  "sedra-living-workforce": "Kill switch SEDRA_DISABLE_LIVING_WORKFORCE; each skill runs only after a manager enables it.",
  "sedra-payment-capture-reconcile": "Off unless SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED is set (SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP always wins): reconciles only captures left open after a failure, never contacts a live gateway, never retries blindly.",
  "sedra-qa-isolation-monitor": "Always runs.",
  "sedra-verification-expiry": "Always runs.",
  "sedra-website-scheduled-publish": "Always runs; per-business scheduled publishes.",
}

/** What must be true before an external dependency can be used. State is computed from code in production-registry.ts. */
export const EXTERNAL: Array<{ id: string; party: string; credentials: string[]; needs: string }> = [
  { id: "erp_gateway", party: "Sedra ERP gateway", credentials: ["SEDRA_ERP_GATEWAY_URL", "SEDRA_ERP_KEY_ID", "SEDRA_ERP_SIGNING_SECRET"], needs: "Gateway deployed and a signing key issued; real-merchant ledgers also need SEDRA_ERP_REAL_MERCHANT_ACTIVATION (owner approval of the ERP architecture)." },
  { id: "tap", party: "Tap Payments", credentials: ["per-business secret_key and publishable_key (stored encrypted)", "SEDRA_BILLING_TAP_SECRET_KEY (subscription billing)"], needs: "Tap test keys to verify, Tap merchant approval for live, then the live payment switches." },
  { id: "benefit", party: "BENEFIT", credentials: ["tranportal_id, tranportal_password, resource_key (per business)"], needs: "Confirmation of the payment inquiry on BENEFIT's test terminal, BENEFIT approval and owner approval; live checkout is closed in code." },
  { id: "credimax", party: "CrediMax", credentials: ["merchant_id, api_password, webhook_secret (per business)"], needs: "A TEST merchant profile to verify, CrediMax approval for live." },
  { id: "firebase", party: "Firebase (Google)", credentials: ["FIREBASE_PROJECT_ID", "FIREBASE_AUTH_SERVER_API_KEY", "SEDRA_PHONE_RECAPTCHA_SITE_KEY", "FIREBASE_IOS_API_KEY"], needs: "Blaze plan with a budget alert, SMS region Bahrain only, Identity Toolkit removed from client keys, a real-device test, then SEDRA_PHONE_PRODUCTION and the platform SMS activation." },
  { id: "google_apple", party: "Google and Apple sign-in", credentials: ["CUSTOMER_GOOGLE_CLIENT_ID", "CUSTOMER_GOOGLE_CLIENT_SECRET", "CUSTOMER_APPLE_SERVICES_ID", "CUSTOMER_APPLE_KEY_ID", "CUSTOMER_APPLE_PRIVATE_KEY", "APPLE_TEAM_ID", "GOOGLE_AUDIENCES", "APPLE_AUDIENCES"], needs: "Credentials set and the client id listed in the audiences; there is no separate production switch." },
  { id: "cloudflare_domains", party: "Cloudflare for SaaS", credentials: ["CLOUDFLARE_SAAS_ZONE_ID", "CLOUDFLARE_SAAS_API_TOKEN"], needs: "Zone id and a token with SSL, Workers Routes and DNS edit; owner approval of DNS changes." },
  { id: "email", party: "Cloudflare Email Service or Resend", credentials: ["SEDRA_EMAIL_PROVIDER", "SEDRA_EMAIL_FROM", "RESEND_API_KEY or CLOUDFLARE_EMAIL_ACCOUNT_ID + CLOUDFLARE_EMAIL_API_TOKEN"], needs: "An onboarded sending domain and one provider fully configured; spend is counted against SEDRA_EMAIL_MONTHLY_BUDGET." },
  { id: "apns", party: "Apple Push Notification service", credentials: ["APNS_BUNDLE_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY", "APNS_TEAM_ID"], needs: "All four set." },
  { id: "claude", party: "Anthropic (Claude API)", credentials: ["ANTHROPIC_API_KEY"], needs: "A Claude Console workspace, verified credits, SEDRA_NATIVE_AI=enabled, the database switch and a business allow-list; live calls in production also need SEDRA_CLAUDE_LIVE_CALLS=owner-approved." },
  { id: "edge_registry", party: "Edge (business registry)", credentials: ["EDGE_API_KEY"], needs: "Key set; the onboarding policy budget (daily_limit, monthly_unit_budget) limits use; each lookup costs paid credits." },
  { id: "bh_locator", party: "Bahrain official address locator", credentials: ["BH_LOCATOR_TOKEN"], needs: "A government token, then SEDRA_BH_LOCATOR." },
  { id: "r2_media_backup", party: "Cloudflare R2 (media, backups)", credentials: ["MEDIA_INGEST_URL", "MEDIA_INGEST_TOKEN", "BACKUP_INGEST_URL", "BACKUP_INGEST_TOKEN", "BACKUP_ENCRYPTION_KEY", "FILE_BACKUP_SOURCE_TOKEN", "FILE_BACKUP_INGEST_TOKEN"], needs: "Ingest Workers deployed; a copy of BACKUP_ENCRYPTION_KEY kept outside Railway." },
]

/** Standing owner constraints checked against the code defaults (production-registry.ts computes each answer). */
export const CONSTRAINTS: Array<{ id: string; text: string }> = [
  { id: "erp_sync", text: "ERP sync off" },
  { id: "erp_activation", text: "Real-merchant ERP activation and auto-provisioning off" },
  { id: "erp_expense", text: "ERP expense emitter off" },
  { id: "erp_inventory", text: "ERP inventory emitter off" },
  { id: "accounting_setup", text: "Accounting setup writes off" },
  { id: "tax_history", text: "Tax registration history off" },
  { id: "vat_entitlement", text: "VAT, expenses and accounting entitlements off unless a plan grants them" },
  { id: "otp_business", text: "Business contact OTP (email and phone) off" },
  { id: "otp_shopper", text: "Shopper and merchant phone one-time codes off" },
  { id: "act_as", text: "Act as Business off" },
  { id: "billing_live", text: "Subscription billing live: false" },
  { id: "live_payments", text: "Live gateway payments off" },
  { id: "guest_checkout", text: "Guest checkout off by default" },
  { id: "real_sms", text: "Real SMS off" },
]

export type Preserved = {
  id: string
  /** What was recorded. */
  text: string
  /** Where it came from. */
  source: string
  /** Set when current code contradicts or has overtaken it. */
  superseded?: string
}

const S203 = "PR #203 capability-matrix.md"

/** Owner decisions and requirements recorded in #203 (dates as #203 gave them). */
export const DECISIONS_203: Preserved[] = [
  { id: "D-2026-11-29-paths", text: "Merchants get sedra.one/<address> website paths; name.sedra.one subdomains through domains.add are contrary to this decision and are to be closed.", source: `${S203} section 2 (name.sedra.one row)` },
  { id: "D-2026-11-29-payouts", text: "Vendor payout recording stays off (SEDRA_PAYOUTS_ENABLED unset).", source: `${S203} section 4 (vendor payout recording row)` },
  { id: "D-2026-12-02-qa-shop", text: "Living Workforce was switched off after the 2026-12-02 qa-shop validation; re-enabling needed separate owner approval.", source: `${S203} section 6 (Living Workforce row)`, superseded: "Owner directive 2026-12-05 (enable by default, #246): the workforce is on by default and SEDRA_LIVING_WORKFORCE is ignored; see the kill switch table." },
  { id: "D-2026-12-03-sign-in", text: "Mobile number with a one-time code, Google and Apple are the production customer sign-in methods on every storefront, the marketplace, custom domains, account pages and checkout; they are not QA-only features.", source: `${S203} section 1 (owner requirement 2026-12-03)` },
  { id: "D-2026-12-03-guest", text: "Guest checkout is a per-merchant preference; sign-in is required by default under v2.", source: `${S203} section 1`, superseded: "Owner decision 2026-12-04: online guest checkout is prohibited for every business; a stored guest setting is ignored (checkout-policy.ts)." },
  { id: "D-2026-12-03-ceilings", text: "Default AI ceilings ship in code so ceilings exist before the owner configures any (owner decision 2026-12-03).", source: "PR #203 claude-api-product-intelligence-config.md context" },
]

/** Known limitations that are not security posture (#203 plus the pre-registry limitations.md). */
export const LIMITATIONS: Preserved[] = [
  { id: "L1", text: "Merchant (non-platform) users cannot use the core Medusa Admin screens; they use the Sedra app and API.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L2", text: "Backend rate limiting is per process; it needs Redis before scaling out to more instances.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L3", text: "Marketplace commission is calculated on line value before order-level discounts; payouts are reported, not transferred.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L4", text: "Multi-step Sedra writes (product, tenant link, inventory) run sequentially after the core workflow and fail closed (an unlinked product is invisible).", source: `${S203}; docs/limitations.md before this change` },
  { id: "L5", text: "ACP and UCP are not implemented (agentic-commerce.md).", source: `${S203}; docs/limitations.md before this change` },
  { id: "L6", text: "Customer accounts are platform-global; order history is brand-scoped. Price sorting on the storefront happens after retrieval (max 48 per page). workers.dev has no CDN cache; public catalog reads use a 30 s isolate cache until custom domains exist.", source: "docs/limitations.md before this change" },
  { id: "L7", text: "Device integration is simulated; no hardware was tested.", source: "docs/limitations.md before this change" },
]
