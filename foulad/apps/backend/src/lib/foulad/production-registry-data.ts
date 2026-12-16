/**
 * Hand-authored facts of the production capability registry (docs/capability-matrix.md).
 *
 * Everything that code can answer (defaults, jobs, modules, entitlements, providers, routes) is NOT written here: it is
 * read from the code by production-registry.ts. This file holds only what code cannot say: who changes a switch, what must be
 * true before it is switched on, which external party a credential comes from, and the information preserved from the
 * retired draft PR #203 (owner decisions, dated production state, owner actions, limitations).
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
  SEDRA_DISABLE_ERP_AUTO_PROVISION: e("Accounting (ERP)", "kill_switch", "Always wins over SEDRA_ERP_REAL_MERCHANT_ACTIVATION: no new ledger is started for a real merchant."),
  SEDRA_DISABLE_SCHEDULED_JOBS: e("Platform", "kill_switch", "Test-only: makes the scheduler's calls a no-op. A production runtime ignores it, so it can never switch the real schedule off."),

  // Accounting and ERP activation
  SEDRA_ERP_REAL_MERCHANT_ACTIVATION: e("Accounting (ERP)", "activation", "Approval gate for new ledgers of real merchants. Needs the owner's approval of the ERP architecture; test businesses and existing ledgers are not affected."),
  SEDRA_ERP_EXPENSE_EMITTER: e("Accounting (ERP)", "activation", "Sends expense events to the ERP. Needs erp_sync on, a configured gateway, a ready ledger and the confirmed wire contract."),
  SEDRA_ERP_INVENTORY_EMITTER: e("Accounting (ERP)", "activation", "Inventory movement ledger and its ERP events. Needs erp_sync on and a ledger; the wire event types are provisional until the gateway confirms them."),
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
  SEDRA_REPORT_PAUSE_MS: e("Reporting", "config", "Pause between report pages."),
  SEDRA_RETENTION_HOLD: e("Retention", "activation", "Pauses closures and purge platform-wide (a legal or security hold)."),
  SEDRA_PROBE_URLS: e("Platform", "config", "URLs probed by the platform health check."),

  // Backups, runtime
  BACKUP_ENCRYPTION_KEY: e("Platform", "secret", "Encrypts nightly backups; backups cannot be restored without it (store a copy outside Railway)."),
  BACKUP_INGEST_TOKEN: e("Platform", "credential", "Backup upload token (R2 ingest)."),
  BACKUP_INGEST_URL: e("Platform", "config", "Backup upload URL."),
  DATABASE_URL: e("Platform", "runtime", "Postgres connection.", "Railway"),
  REDIS_URL: e("Platform", "runtime", "Redis connection.", "Railway"),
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
  "foulad-database-backup": "Runs when the BACKUP_* variables are set.",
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
  { id: "r2_media_backup", party: "Cloudflare R2 (media, backups)", credentials: ["MEDIA_INGEST_URL", "MEDIA_INGEST_TOKEN", "BACKUP_INGEST_URL", "BACKUP_INGEST_TOKEN", "BACKUP_ENCRYPTION_KEY"], needs: "Ingest Workers deployed; a copy of BACKUP_ENCRYPTION_KEY kept outside Railway." },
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
const SNAPSHOT = "snapshot of 2026-12-03 (foulad/main c527c61878), not re-verified"

/** Owner decisions and requirements recorded in #203 (dates as #203 gave them). */
export const DECISIONS_203: Preserved[] = [
  { id: "D-2026-11-29-paths", text: "Merchants get sedra.one/<address> website paths; name.sedra.one subdomains through domains.add are contrary to this decision and are to be closed.", source: `${S203} section 2 (name.sedra.one row)` },
  { id: "D-2026-11-29-payouts", text: "Vendor payout recording stays off (SEDRA_PAYOUTS_ENABLED unset).", source: `${S203} section 4 (vendor payout recording row)` },
  { id: "D-2026-12-02-qa-shop", text: "Living Workforce was switched off after the 2026-12-02 qa-shop validation; re-enabling needed separate owner approval.", source: `${S203} section 6 (Living Workforce row)`, superseded: "Owner directive 2026-12-05 (enable by default, #246): the workforce is on by default and SEDRA_LIVING_WORKFORCE is ignored; see the kill switch table." },
  { id: "D-2026-12-03-sign-in", text: "Mobile number with a one-time code, Google and Apple are the production customer sign-in methods on every storefront, the marketplace, custom domains, account pages and checkout; they are not QA-only features.", source: `${S203} section 1 (owner requirement 2026-12-03)` },
  { id: "D-2026-12-03-guest", text: "Guest checkout is a per-merchant preference; sign-in is required by default under v2.", source: `${S203} section 1`, superseded: "Owner decision 2026-12-04: online guest checkout is prohibited for every business; a stored guest setting is ignored (checkout-policy.ts)." },
  { id: "D-2026-12-03-ceilings", text: "Default AI ceilings ship in code so ceilings exist before the owner configures any (owner decision 2026-12-03).", source: "PR #203 claude-api-product-intelligence-config.md context" },
]

/** Production variable and setting states read by #203 on 2026-12-03 (names only, never values). */
export const PRODUCTION_STATE_203: Preserved[] = [
  { id: "P-ip-secret", text: "SEDRA_STOREFRONT_IP_SECRET unset on Railway and on the four storefront Workers (sedra-sites, foulad-os-store-foulad, foulad-os-store-market, foulad-os-store-midad).", source: `${S203} sections 1 and 11 step 1` },
  { id: "P-customer-credentials", text: "Customer Google and Apple credentials set on Railway (client id, secret, services id, key, key id, team id, audiences).", source: "PR #203 environment-inventory.md" },
  { id: "P-auth-v2", text: "SEDRA_CUSTOMER_AUTH_V2 recorded as qa in the registry body and as 1 in the environment inventory diff of the same PR: the two disagree and neither was re-verified.", source: `${S203} section 1 versus PR #203 environment-inventory.md`, superseded: "Code default is on (customer-auth-v2.ts); what Railway holds today must be read from Railway." },
  { id: "P-google-apple-switches", text: "SEDRA_GOOGLE_PRODUCTION and SEDRA_APPLE_PRODUCTION unset, Google and Apple sign-in awaiting_validation.", source: `${S203} section 1`, superseded: "customer-auth-status.ts ignores these switches (enable by default); both methods are production once configured." },
  { id: "P-phone", text: "Shopper phone limited to Firebase test numbers: SEDRA_PHONE_PRODUCTION, SEDRA_STOREFRONT_IP_SECRET, FIREBASE_IOS_API_KEY and SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY unset; SMS capped at 25 a day and 500 a month by Core.", source: `${S203} section 1` },
  { id: "P-email", text: "No email provider configured (RESEND_API_KEY and CLOUDFLARE_EMAIL_* unset); email sign-in codes, recovery and lifecycle notices fail closed.", source: `${S203} sections 1 and 7` },
  { id: "P-domains", text: "CLOUDFLARE_SAAS_ZONE_ID and CLOUDFLARE_SAAS_API_TOKEN unset: custom domains do an ownership check only.", source: `${S203} section 2` },
  { id: "P-live-payments", text: "SEDRA_LIVE_PAYMENTS_ENABLED, SEDRA_LIVE_PAYMENTS_BUSINESSES and SEDRA_LIVE_PAYMENT_MAX unset; live charging also waits for the payment amount mismatch correction (V2).", source: `${S203} section 4` },
  { id: "P-native-ai", text: "SEDRA_NATIVE_AI and ANTHROPIC_API_KEY unset; SEDRA_OWNER_ACTOR_IDS set; real businesses were created only by a super admin approving a waiting-list application.", source: `${S203} sections 6 and 8`, superseded: "registration_mode now defaults to public (owner decision 2026-12-05, onboarding/policy.ts)." },
  { id: "P-misc", text: "Set in production: APNS_* (all four), EDGE_API_KEY, MEDIA_INGEST_URL and MEDIA_INGEST_TOKEN, BACKUP_*, SEDRA_BUSINESS_WORKSPACE, SEDRA_CAMPAIGNS, SEDRA_LIVING_OFFICE. Unset: SEDRA_BH_LOCATOR and BH_LOCATOR_TOKEN, SEDRA_PAYOUTS_ENABLED, SEDRA_SIGN_IN_REQUIRED_DEFAULT, SEDRA_PHONE_VERIFICATION.", source: `${SNAPSHOT}; ${S203} sections 6, 7, 8, 9`, superseded: "The enable variables are ignored since #246; the others are unchanged in code." },
  { id: "P-qa", text: "QA stores: market.sedra.one showed a 'Demonstration store with sample data' footer from settings.demo_data; the owner was to confirm whether that store is still demonstration data. Storefront edge health probe stayed off (cron and KV commented out in wrangler.jsonc) awaiting owner confirmation.", source: `${S203} section 2` },
]

/** The ordered owner actions of #203 section 11, each marked where current code has overtaken it. */
export const OWNER_ACTIONS_203: Preserved[] = [
  { id: "A1", text: "Signed shopper IP: generate one random 32+ character value and set SEDRA_STOREFRONT_IP_SECRET on Railway (sedra-backend) and as a secret on the four storefront Workers. No spend.", source: `${S203} section 11 step 1` },
  { id: "A2", text: "Google and Apple: one real sign-in each by a person on a QA business, then set the production switches (owner-auth-setup-checklist.md sections 1, 2, 5).", source: `${S203} section 11 step 2`, superseded: "The switches are ignored in code; the real sign-in check remains advisable before relying on the methods." },
  { id: "A3", text: "G1 guest-checkout review: confirm for every business with guest checkout enabled that it is the merchant's intended policy.", source: `${S203} section 11 step 3`, superseded: "Guest checkout is prohibited (2026-12-04); the stored settings are ignored and listed by the platform admin audit." },
  { id: "A4", text: "Customer authentication v2 everywhere: set SEDRA_CUSTOMER_AUTH_V2=1 after steps 2 and 3.", source: `${S203} section 11 step 4`, superseded: "v2 is the code default; only an explicit 0 or qa changes it." },
  { id: "A5", text: "Mobile number: Firebase Blaze with a budget alert, SMS region Bahrain only, Identity Toolkit API removed from every client key, FIREBASE_IOS_API_KEY and SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY set, a real-device test, then SEDRA_PHONE_PRODUCTION=1 and platform SMS activation (owner-auth-setup-checklist-firebase.md). Spends SMS, capped by Core.", source: `${S203} section 11 step 5` },
  { id: "A6", text: "Living Workforce: decide whether to set SEDRA_LIVING_WORKFORCE=1, then apply the defaults to existing businesses in the admin Workforce tab.", source: `${S203} section 11 step 6`, superseded: "On by default; use SEDRA_DISABLE_LIVING_WORKFORCE to switch off." },
  { id: "A7", text: "Living Office: Sedra-Apple build confirmation and per-business owner approval.", source: `${S203} section 11 step 7` },
  { id: "A8", text: "Email provider: Cloudflare Email or Resend credentials; spends within the plan allowance.", source: `${S203} section 11 step 8` },
  { id: "A9", text: "Custom domains: CLOUDFLARE_SAAS_ZONE_ID and CLOUDFLARE_SAAS_API_TOKEN.", source: `${S203} section 11 step 9` },
  { id: "A10", text: "Live payments: merchant gateway accounts and keys, the V2 amount-mismatch correction, then the D18 switches.", source: `${S203} section 11 step 10` },
  { id: "A11", text: "Native AI: a Claude Console workspace, ANTHROPIC_API_KEY, verified credits, SEDRA_NATIVE_AI=enabled.", source: `${S203} section 11 step 11` },
  { id: "A12", text: "Public merchant registration: only after A5 and the owner's authorization.", source: `${S203} section 11 step 12`, superseded: "registration_mode defaults to public (owner decision 2026-12-05); the phone requirement applies only while real phone verification is available." },
]

/** Known limitations: #203 section 'Known technical limitations' plus the pre-registry limitations.md and production-readiness.md items. */
export const LIMITATIONS: Preserved[] = [
  { id: "L1", text: "Merchant (non-platform) users cannot use the core Medusa Admin screens; they use the Sedra app and API.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L2", text: "Backend rate limiting is per process; it needs Redis before scaling out to more instances.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L3", text: "Marketplace commission is calculated on line value before order-level discounts; payouts are reported, not transferred.", source: `${S203}; docs/limitations.md before this change` },
  { id: "L4", text: "Multi-step Sedra writes (product, tenant link, inventory) run sequentially after the core workflow and fail closed (an unlinked product is invisible).", source: `${S203}; docs/limitations.md before this change` },
  { id: "L5", text: "ACP and UCP are not implemented (agentic-commerce.md).", source: `${S203}; docs/limitations.md before this change` },
  { id: "L6", text: "Customer accounts are platform-global; order history is brand-scoped. Price sorting on the storefront happens after retrieval (max 48 per page). workers.dev has no CDN cache; public catalog reads use a 30 s isolate cache until custom domains exist.", source: "docs/limitations.md before this change" },
  { id: "L7", text: "Device integration is simulated; no hardware was tested.", source: "docs/limitations.md before this change" },
  { id: "L8", text: "Developer sign-in on production (FOULAD_DEV_AUTH_SECRET) stays for the automated suites, restricted since 2026-11-29 to reserved test addresses, never platform admin, test businesses only; removing the variable stops the production suites.", source: "docs/limitations.md before this change" },
  { id: "L9", text: "Dependabot: 149 of 150 alerts were in upstream's docs site (www/) and the monorepo yarn.lock, not deployed; the one Foulad alert (ajv) was fixed with an npm override and npm audit --omit=dev reported 0 vulnerabilities for backend, MCP gateway and storefront.", source: "docs/limitations.md before this change", superseded: "Counts date from the original assessment; re-run the audit before relying on them." },
]

/** Outstanding external actions from the pre-registry limitations.md and production-readiness.md (their ages are unknown). */
export const EXTERNAL_ACTIONS_LEGACY: Preserved[] = [
  { id: "X1", text: "Store a copy of BACKUP_ENCRYPTION_KEY outside Railway; backups cannot be restored without it.", source: "docs/limitations.md before this change" },
  { id: "X2", text: "Payment merchant accounts and sandbox credentials (Tap, MyFatoorah, APS, BENEFIT via bank), and confirmation of the gateways the WooCommerce stores use today.", source: "docs/limitations.md before this change" },
  { id: "X3", text: "R2 API token (S3 credentials) if admin users should upload product images to R2. DNS approval for production custom domains.", source: "docs/limitations.md before this change" },
  { id: "X4", text: "iOS identifiers: bundle id and Apple Team ID (APPLE_AUDIENCES), Google iOS OAuth client id (GOOGLE_AUDIENCES), APNs auth key (.p8) with key id; super-admin login emails for FOULAD_SUPERADMIN_EMAILS (and the relay address if Apple Hide My Email is used).", source: "docs/limitations.md before this change" },
  { id: "X5", text: "Production readiness gaps recorded earlier: HSTS and Cloudflare WAF rules on own zones; Railway Pro PITR or an external uptime monitor and an on-call contact (alert monitors are Pro-only); branch protection requiring foulad-ci before merge; capacity (0.5 vCPU / 0.75 GB single instance: raise CPU, split worker, load test, Redis-backed rate limiting before replicas); MFA for platform admins; privacy policy, terms, PDPL review and VAT invoicing format; WooCommerce migration tooling and dry runs per store.", source: "docs/production-readiness.md before this change" },
  { id: "X6", text: "Backups: nightly encrypted logical backups to R2 with 14-day retention; restore was tested (Railway's own backups are Pro-only).", source: "docs/capability-matrix.md and docs/production-readiness.md before this change" },
]

/** Doc statuses #203 corrected that the generated registry now supersedes. */
export const DOC_CORRECTIONS_203: Preserved[] = [
  { id: "C1", text: "living-office-contracts.md and mcp-authorization.md: both features are deployed (gateway Worker foulad-os-mcp, https://mcp.sedra.one; SEDRA_LIVING_OFFICE on).", source: "PR #203 living-office-contracts.md, mcp-authorization.md" },
  { id: "C2", text: "claude-api-product-intelligence-config.md: SEDRA_OWNER_ACTOR_IDS is set in production (do not change it as part of a code change).", source: "PR #203 claude-api-product-intelligence-config.md" },
  { id: "C3", text: "README status: in production for real businesses with offline payments; live payments and other switches are listed in the registry.", source: "PR #203 README.md" },
]
