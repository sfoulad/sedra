import { captureSweepEnabled } from "./payment-capture-guard"
import fs from "fs"
import path from "path"
import "./capabilities"
import { listCapabilities } from "./registry"
import { FEATURE_FLAGS, featureEnabled, featureEnv, type FeatureFlag } from "./feature-flags"
import { customerAuthV2Mode } from "./customer-auth-v2"
import { platformDefaultRequiresSignIn, GUEST_CHECKOUT_PROHIBITED } from "./checkout-policy"
import { actAsEnabled } from "./act-as"
import { accountDeletionJobEnabled } from "./complete-account-deletions"
import { accountingSetupWritesEnabled } from "./accounting-setup"
import { taxHistoryEnabled } from "./tax-history"
import { contactOtpEnabled } from "./business-contact-otp"
import { erpAutoProvisionEnabled, erpSyncEnabled } from "./erp/outbox"
import { expenseEmitterEnabled } from "./erp/expense-emit"
import { vatPaymentEmitterEnabled } from "./erp/purchasing"
import { bankAllocationEnabled } from "./erp/bank-allocation-state"
import { inventoryEmitterEnabled } from "./erp/inventory-movement"
import { standaloneRefundEnabled } from "./erp/external-refund-event"
import { heldRefundReconcileEnabled } from "./erp/held-refunds"
import { parseReleaseAllowlist } from "./erp/release-allowlist"
import { lineTaxClassEnabled } from "./erp/line-tax-treatment"
import { depositProviderEnabled } from "./erp/events"
import { procurementEnabled } from "./erp/purchase-order-contract"
import { erpGatewayConfig } from "./erp/client"
import { liveBusinessAllowed } from "./live-payments"
import { customerAuthStatus } from "./customer-auth-status"
import { envEnabled as nativeAiEnabled } from "./native-ai/control"
import { appleEnabled } from "./subscriptions/provider-pricing"
import { tapBillingConfig } from "./subscriptions/tap-billing"
import { SUBSCRIPTION_CHARGING_LIVE } from "./subscriptions/charging-guard"
import { BILLING_MODE } from "./billing"
import { PHONE_SMS_DEFAULTS } from "./shopper-phone/settings"
import { emailProvider } from "./email"
import { PROVIDERS } from "./payment-providers"
import { benefitCheckoutBlocked } from "./gateways/benefit"
import { POLICY_DEFAULTS } from "./onboarding/policy"
import { MODULES, moduleOfCapability } from "./business-modules"
import { entitlementCatalog, FEATURE_UNSET_VALUES } from "./entitlement-catalog"
import {
  CONSTRAINTS,
  DECISIONS_203,
  ENV,
  EXTERNAL,
  JOB_GATES,
  LIMITATIONS,
  NOT_ENV,
  type Preserved,
} from "./production-registry-data"

/**
 * The production capability registry: renders docs/capability-matrix.md from the code.
 *
 * Defaults are EXECUTED, not read from comments: every predicate below is called with an explicit environment of its own
 * (`PROD`: a production runtime with no variable set), so the answer is the code default whatever the test runner's
 * environment holds. `renderRegistry()` is pure and deterministic (no dates, no commit ids, no line numbers).
 * Regenerate with `npm run docs:registry` (backend directory); production-registry.unit.spec.ts fails when the file differs.
 */
type Env = Record<string, string | undefined>
/** A production runtime with nothing set: "what does the code do when the operator sets nothing". */
const PROD: Env = { NODE_ENV: "production" }

const SRC = path.resolve(__dirname, "../..")
export const REGISTRY_DOC = path.resolve(SRC, "../../../docs/capability-matrix.md")

/** Runs fn with process.env replaced by `env`, for the few predicates that read process.env directly. */
function withEnv<T>(env: Env, fn: () => T): T {
  const saved = { ...process.env }
  for (const k of Object.keys(process.env)) delete process.env[k]
  Object.assign(process.env, env)
  try {
    return fn()
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, saved)
  }
}

const onOff = (b: boolean) => (b ? "ON" : "off")
const cell = (s: unknown) => String(s).replace(/\|/g, "/").replace(/\n/g, " ")
const code = (s: string) => `\`${s}\``

/* ------------------------------------------------------------------ probes */

/** The code default of each activation or kill switch, as the code itself answers it. */
export const PROBES: Record<string, () => string> = {
  SEDRA_DISABLE_BUSINESS_WORKSPACE: () => onOff(featureEnabled("business_workspace", PROD)),
  SEDRA_DISABLE_LIVING_OFFICE: () => onOff(featureEnabled("living_office", PROD)),
  SEDRA_DISABLE_CAMPAIGNS: () => onOff(featureEnabled("campaigns", PROD)),
  SEDRA_DISABLE_LIVING_WORKFORCE: () => onOff(featureEnabled("living_workforce", PROD)),
  SEDRA_DISABLE_ERP_SYNC: () => onOff(featureEnabled("erp_sync", PROD)),
  SEDRA_DISABLE_ERP_AUTO_PROVISION: () => `real-merchant provisioning ${onOff(erpAutoProvisionEnabled(PROD))}`,
  SEDRA_ERP_REAL_MERCHANT_ACTIVATION: () => onOff(erpAutoProvisionEnabled(PROD)),
  SEDRA_ERP_EXPENSE_EMITTER: () => onOff(expenseEmitterEnabled(PROD)),
  SEDRA_ERP_VAT_PAYMENT_EMITTER: () => onOff(vatPaymentEmitterEnabled(PROD)),
  SEDRA_ERP_INVENTORY_EMITTER: () => onOff(inventoryEmitterEnabled(PROD)),
  SEDRA_ERP_STANDALONE_REFUND: () => onOff(standaloneRefundEnabled(PROD)),
  SEDRA_ERP_BANK_ALLOCATION: () => onOff(bankAllocationEnabled(PROD)),
  SEDRA_ERP_LINE_TAX_CLASS: () => onOff(lineTaxClassEnabled(PROD)),
  SEDRA_ERP_DEPOSIT_PROVIDER: () => onOff(depositProviderEnabled(PROD)),
  SEDRA_ERP_PROCUREMENT: () => onOff(procurementEnabled(PROD)),
  SEDRA_ERP_RELEASE_HELD_ALLOWLIST: () => { const a = parseReleaseAllowlist(PROD).allow; const n = Object.values(a).reduce((t, x) => t + x.length, 0); return n ? `on (${Object.keys(a).length} reason(s), ${n} type(s))` : "off (nothing releasable)" },
  SEDRA_HELD_REFUND_RECONCILE_ENABLED: () => onOff(heldRefundReconcileEnabled(PROD)),
  SEDRA_ACCOUNTING_SETUP_WRITES: () => onOff(accountingSetupWritesEnabled(PROD)),
  SEDRA_TAX_REGISTRATION_HISTORY: () => onOff(taxHistoryEnabled(PROD)),
  SEDRA_ACT_AS_ENABLED: () => onOff(actAsEnabled(PROD)),
  SEDRA_ACCOUNT_DELETION_JOB_ENABLED: () => onOff(accountDeletionJobEnabled(PROD)),
  SEDRA_CUSTOMER_AUTH_V2: () => `mode ${customerAuthV2Mode(PROD)}`,
  SEDRA_SIGN_IN_REQUIRED_DEFAULT: () => `legacy platform default requires sign-in: ${onOff(platformDefaultRequiresSignIn(PROD))}`,
  SEDRA_BUSINESS_EMAIL_OTP: () => onOff(contactOtpEnabled("email", PROD)),
  SEDRA_BUSINESS_PHONE_OTP: () => onOff(contactOtpEnabled("phone", PROD)),
  SEDRA_LIVE_PAYMENTS_ENABLED: () => onOff(liveBusinessAllowed({ id: "any" }, { ...PROD, SEDRA_LIVE_PAYMENTS_BUSINESSES: "any" })),
  SEDRA_BILLING_APPLE_ENABLED: () => onOff(appleEnabled(PROD)),
  SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED: () => onOff(captureSweepEnabled(PROD)),
  SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP: () => onOff(captureSweepEnabled({ ...PROD, SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED: "1" })),
  SEDRA_BILLING_TAP_MODE: () => `mode ${tapBillingConfig(PROD).mode ?? "none"}`,
  SEDRA_NATIVE_AI: () => onOff(nativeAiEnabled(PROD)),
  SEDRA_PHONE_PRODUCTION: () => `shopper phone production ${onOff(customerAuthStatus(PROD, null).phone.production)}`,
  SEDRA_EMAIL_PROVIDER: () => `provider ${emailProvider(PROD) ?? "none"}`,
  SEDRA_ERP_GATEWAY_URL: () => `gateway ${erpGatewayConfig(PROD) ? "configured" : "not configured"}`,
}

/** Defaults that the code answers only through a stored constant (checked by source pattern in the unit spec). */
export const DECLARED_DEFAULTS: Record<string, { file: string; pattern: RegExp; value: string }> = {
  SEDRA_PAYOUTS_ENABLED: { file: "lib/foulad/reporting.ts", pattern: /SEDRA_PAYOUTS_ENABLED === "1"/, value: "off (only exactly 1 turns it on)" },
  SEDRA_PHONE_VERIFICATION: { file: "lib/foulad/onboarding/phone.ts", pattern: /SEDRA_PHONE_VERIFICATION === "1"/, value: "off (only exactly 1 turns it on)" },
  CUSTOMER_PHONE_SIGNIN: { file: "lib/foulad/customer-auth-status.ts", pattern: /CUSTOMER_PHONE_SIGNIN === "1"/, value: "off (only exactly 1 turns it on)" },
  SEDRA_BH_LOCATOR: { file: "lib/foulad/address/core.ts", pattern: /SEDRA_BH_LOCATOR/, value: "off (unset)" },
  SEDRA_RETENTION_HOLD: { file: "lib/foulad/customer-lifecycle.ts", pattern: /SEDRA_RETENTION_HOLD/, value: "no hold (unset)" },
  SEDRA_REGISTRY_EDGE: { file: "lib/foulad/onboarding/business-registry.ts", pattern: /SEDRA_REGISTRY_EDGE !== "disabled"/, value: "on when EDGE_API_KEY is set" },
  SEDRA_REGISTRY_BH_SIJILAT: { file: "lib/foulad/onboarding/business-registry.ts", pattern: /SEDRA_REGISTRY_BH_SIJILAT === "authorized"/, value: "manual (only authorized switches)" },
  SEDRA_TEST_REGISTRY: { file: "lib/foulad/onboarding/business-registry.ts", pattern: /SEDRA_TEST_REGISTRY === "1"/, value: "off in production (only exactly 1; always on in local development)" },
  SEDRA_CLAUDE_LIVE_CALLS: { file: "lib/foulad/native-ai/providers/claude.ts", pattern: /SEDRA_CLAUDE_LIVE_CALLS !== "owner-approved"/, value: "refused in production (needs owner-approved)" },
  SEDRA_ERP_MIGRATION_CONFIRMED: { file: "lib/foulad/accounting-setup-erp-migration.ts", pattern: /SEDRA_ERP_MIGRATION_CONFIRMED/, value: "not ready (unset)" },
  SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK: { file: "lib/foulad/app-client.ts", pattern: /SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK/, value: "on (only false, 0, off or no turns it off)" },
  SEDRA_DISABLE_SCHEDULED_JOBS: { file: "lib/foulad/jobs.ts", pattern: /SEDRA_DISABLE_SCHEDULED_JOBS === "1" && !isProductionRuntime/, value: "never effective in production" },
}

/* ------------------------------------------------------------ constraints */

type Conformance = { id: string; text: string; code_default: string; conforms: "yes" | "NO" | "conditional"; detail: string }

/** Evaluates each standing owner constraint against the code defaults. Reported, never enforced (no default is changed here). */
export function constraintReport(): Conformance[] {
  const ent = (k: string) => FEATURE_UNSET_VALUES[k] === true
  const unsetOn = ["erp_accounting", "expenses", "vat_reports", "banking", "invoices_full", "quotations", "purchasing"].filter(ent)
  const phone = customerAuthStatus(PROD, null).phone
  const answers: Record<string, Omit<Conformance, "id" | "text">> = {
    erp_sync: featureEnabled("erp_sync", PROD)
      ? { code_default: "ON (kill switch only)", conforms: "NO", detail: "SEDRA_DISABLE_ERP_SYNC is the only control; the outbox job (every minute) and sweep job (every 10 minutes) run, and test businesses and businesses with a ledger are eligible. Real merchants without a ledger stay closed (next row); the gateway is not configured by default so rows wait." }
      : { code_default: "off", conforms: "yes", detail: "" },
    erp_activation: erpAutoProvisionEnabled(PROD)
      ? { code_default: "ON", conforms: "NO", detail: "" }
      : { code_default: "off", conforms: "yes", detail: "SEDRA_ERP_REAL_MERCHANT_ACTIVATION unset. The Jest setup (integration-tests/setup.js) sets it to 1 for tests only." },
    erp_expense: expenseEmitterEnabled(PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "" },
    erp_inventory: inventoryEmitterEnabled(PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "" },
    accounting_setup: accountingSetupWritesEnabled(PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "Reads are always on." },
    tax_history: taxHistoryEnabled(PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "A business is not VAT-registered until it registers." },
    vat_entitlement: unsetOn.length
      ? { code_default: `unset = included for ${unsetOn.map((k) => `features.${k}`).join(", ")}`, conforms: "NO", detail: "A plan version that does not set these keys includes them (entitlement-catalog.ts unset_value). Real access still needs ERP eligibility (previous rows)." }
      : { code_default: "unset = not included", conforms: "yes", detail: "" },
    otp_business: contactOtpEnabled("email", PROD) || contactOtpEnabled("phone", PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "" },
    otp_shopper: phone.production || phone.available
      ? { code_default: "available", conforms: "NO", detail: "" }
      : { code_default: "off", conforms: "yes", detail: "Needs CUSTOMER_PHONE_SIGNIN, SEDRA_PHONE_VERIFICATION and Firebase configuration." },
    act_as: actAsEnabled(PROD) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "" },
    billing_live: SUBSCRIPTION_CHARGING_LIVE === false && BILLING_MODE === "sandbox" && tapBillingConfig(PROD).mode === null
      ? { code_default: `SUBSCRIPTION_CHARGING_LIVE=${SUBSCRIPTION_CHARGING_LIVE}, BILLING_MODE=${BILLING_MODE}`, conforms: "yes", detail: "Code constants: changing them is a code change." }
      : { code_default: "live", conforms: "NO", detail: "" },
    live_payments: liveBusinessAllowed({ id: "any" }, { ...PROD, SEDRA_LIVE_PAYMENTS_BUSINESSES: "any" }) ? { code_default: "ON", conforms: "NO", detail: "" } : { code_default: "off", conforms: "yes", detail: "Also BENEFIT live checkout is closed in code." },
    guest_checkout:
      customerAuthV2Mode(PROD) === "on" && !platformDefaultRequiresSignIn(PROD)
        ? { code_default: `v2 on, guest checkout prohibited (${GUEST_CHECKOUT_PROHIBITED})`, conforms: "conditional", detail: "Conforms only while SEDRA_CUSTOMER_AUTH_V2 is unset or 1. The underlying legacy default (SEDRA_SIGN_IN_REQUIRED_DEFAULT unset) allows guests, so an explicit 0, or qa for real businesses, reopens guest checkout; setting guest_checkout=true is refused in every mode." }
        : { code_default: "guests allowed", conforms: "NO", detail: "" },
    real_sms: PHONE_SMS_DEFAULTS.sms_enabled || phone.production
      ? { code_default: "ON", conforms: "NO", detail: "" }
      : { code_default: `shopper_phone_sms.sms_enabled=${PHONE_SMS_DEFAULTS.sms_enabled}; SEDRA_PHONE_PRODUCTION unset`, conforms: "yes", detail: "Firebase test numbers only until the owner activates SMS (platform setting, platform admin)." },
  }
  return CONSTRAINTS.map((c) => ({ id: c.id, text: c.text, ...answers[c.id] }))
}

/* ---------------------------------------------------------- code scanners */

const walk = (dir: string, accept: (f: string) => boolean, skip: (d: string) => boolean = () => false): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name)
    if (d.isDirectory()) return skip(d.name) ? [] : walk(p, accept, skip)
    return accept(p) ? [p] : []
  })

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

/** Every environment variable name the backend source reads or names in code (comments and tests excluded). */
export function scanEnvNames(): Map<string, string[]> {
  const out = new Map<string, Set<string>>()
  const files = walk(SRC, (f) => /\.tsx?$/.test(f) && !/\.(spec|test)\./.test(f) && !/production-registry(-data)?\.ts$/.test(f), (d) => d === "__tests__" || d === "node_modules")
  for (const f of files) {
    const src = stripComments(fs.readFileSync(f, "utf8"))
    const add = (n: string) => out.set(n, (out.get(n) ?? new Set()).add(path.relative(SRC, f)))
    for (const m of src.matchAll(/\bSEDRA_[A-Z0-9_]*[A-Z0-9]\b/g)) add(m[0])
    for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\benv\??\.([A-Z][A-Z0-9_]{2,})|(?:process\.env|\benv)\[\s*"([A-Z][A-Z0-9_]+)"\s*\]/g)) add((m[1] || m[2] || m[3]) as string)
  }
  return new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]))
}

type Route = { path: string; methods: string[] }
export function scanRoutes(): Route[] {
  const base = path.join(SRC, "api")
  return walk(base, (f) => /[\\/]route\.ts$/.test(f))
    .map((f) => {
      const rel = path.relative(base, path.dirname(f)).split(path.sep).join("/")
      const methods = [...fs.readFileSync(f, "utf8").matchAll(/export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1] as string)
      return { path: "/" + rel.replace(/\[([^\]]+)\]/g, ":$1"), methods: [...new Set(methods)].sort() }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

export type JobInfo = { name: string; schedule: string }
export function scanJobs(): JobInfo[] {
  const dir = path.join(SRC, "jobs")
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => {
      const src = fs.readFileSync(path.join(dir, f), "utf8")
      const m = /export const config = \{ name: "([^"]+)", schedule: "([^"]+)"/.exec(src)
      return m ? { name: m[1] as string, schedule: m[2] as string } : null
    })
    .filter((j): j is JobInfo => !!j)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/* ------------------------------------------------------------------ render */

const table = (head: string[], rows: string[][]) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n")

const preservedList = (items: Preserved[]) =>
  items.map((p) => `- **${p.id}** ${p.text} _Source: ${p.source}._${p.superseded ? ` **Superseded:** ${p.superseded}` : ""}`).join("\n")

const FLAG_NOTE: Record<FeatureFlag, string> = {
  business_workspace: "Business Workspace capabilities, memory scopes, housekeeping job",
  living_office: "Living Office capabilities, subscriber, lifecycle job (also needs the platform build gate and per-business activation)",
  campaigns: "Commerce Calendar and campaigns: capabilities, routes, storefront overlay, jobs",
  living_workforce: "Living Workforce engine: capabilities, job, subscriber (each skill still needs a manager of the business to enable it)",
  erp_sync: "Core to ERP financial event outbox and accounting.* capabilities",
  policy_gate: "Business policy enforcement gate: assistants are refused when promotions.create or catalog.prices.bulk_update breaks an active policy; acts only where an applicable active policy exists; one business can also be switched out by a platform administrator",
}

export function renderRegistry(): string {
  const L: string[] = []
  const push = (...s: string[]) => L.push(...s)
  const caps = listCapabilities()
  const conf = constraintReport()
  const names = scanEnvNames()
  const nameList = [...names.keys()]

  push(
    "# Sedra production capability registry",
    "",
    "<!-- GENERATED by `npm run docs:registry` (foulad/apps/backend) from src/lib/foulad/production-registry.ts. Do not edit by hand:",
    "     production-registry.unit.spec.ts fails the build when this file differs from what the code produces. -->",
    "",
    "This is the one authoritative record of what Sedra's code does by default in production, who can change each switch and",
    "what must be true before it is turned on. Where another document gives a different production status, this page wins.",
    "",
    "- **How it is built.** Defaults are produced by calling the real predicates in the code with an empty production",
    "  environment (a production runtime, no variable set), not copied from comments. The environment-variable inventory is",
    "  a scan of the source: a variable that the code reads but this registry does not classify fails the unit test.",
    "- **What it cannot know.** The values that Railway and Cloudflare hold today, and the database settings (platform",
    "  settings, onboarding policies, plan versions, per-business activations), are not in the code. They are held privately,",
    "  not in this public repository.",
    "- **Who changes what.** Environment variables: the owner (Railway variable on `sedra-backend`, effective on redeploy; Worker",
    "  variables and secrets for the storefront and MCP Workers). Code constants: a pull request with the owner's approval.",
    "  Database settings: a platform administrator in the Sedra app, or the business owner for business settings.",
    "- **Capability detail** (roles, approvals, MCP coverage, tests) is in the generated [mcp-coverage.md](mcp-coverage.md); this page does not repeat it.",
    ""
  )

  push("## 1. Standing owner constraints against the code defaults", "")
  push("Reported, never enforced: this task changes no default. A row marked NO is a place where the code default contradicts the constraint.", "")
  push(table(["Constraint", "Code default", "Conforms", "Detail"], conf.map((c) => [c.text, c.code_default, c.conforms, c.detail])), "")

  push("## 2. Release kill switches (feature-flags.ts)", "")
  push("Owner directive 2026-12-05 (enable by default): each feature below is ON unless its kill switch is set to 1, true, on or yes. The older enable variables are ignored.", "")
  push(
    table(
      ["Feature", "Kill switch", "Code default", "What it covers", "Who can change"],
      FEATURE_FLAGS.map((f) => [f, code(featureEnv(f)), onOff(featureEnabled(f, PROD)), FLAG_NOTE[f], "owner (Railway variable)"])
    ),
    ""
  )

  push("## 3. Activation, money, sign-in and AI gates", "")
  push("Every environment variable that switches behaviour. Default = what the code does with the variable unset in production.", "")
  const gateKinds = new Set(["activation", "kill_switch"])
  const gates = Object.entries(ENV).filter(([n, i]) => gateKinds.has(i.kind) && !FEATURE_FLAGS.some((f) => featureEnv(f) === n)).sort(([a], [b]) => a.localeCompare(b))
  push(
    table(
      ["Variable", "Area", "Kind", "Code default", "Who can change", "What must be true to enable"],
      gates.map(([n, i]) => [code(n), i.area, i.kind === "kill_switch" ? "kill switch" : "activation", PROBES[n]?.() ?? DECLARED_DEFAULTS[n]?.value ?? "unset", i.who, i.note])
    ),
    ""
  )

  push("### Database settings and code constants that gate behaviour", "")
  const policyScalars = Object.entries(POLICY_DEFAULTS).filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
  push(
    table(
      ["Gate", "Code default", "Who can change", "Notes"],
      [
        ["Shopper SMS activation (`shopper_phone_sms.sms_enabled`)", String(PHONE_SMS_DEFAULTS.sms_enabled), "platform administrator", `Daily and monthly limits default to ${PHONE_SMS_DEFAULTS.daily_limit} and ${PHONE_SMS_DEFAULTS.monthly_limit}; Core caps them lower still under v2 (sms-cap.ts).`],
        ["`SUBSCRIPTION_CHARGING_LIVE` (subscriptions/charging-guard.ts)", String(SUBSCRIPTION_CHARGING_LIVE), "code change with owner approval", "While false, every subscription charge, Tap live mode and Apple production purchase is refused before a request is built."],
        ["`BILLING_MODE` (billing.ts)", BILLING_MODE, "code change with owner approval", "Sedra platform billing is sandbox only."],
        ["BENEFIT live checkout", benefitCheckoutBlocked("live") ?? "open", "code change with owner approval", "Closed in code; sandbox checkout is open for authorized testing."],
        ["Guest checkout setting `settings.checkout.guest_checkout`", `refused (${GUEST_CHECKOUT_PROHIBITED}) when true`, "nobody", "A stored value is ignored under v2; storing true is refused in every mode."],
        ...policyScalars.map(([k, v]) => [`Onboarding policy \`${k}\``, String(v), "platform administrator", "Database-backed; this is the default when no row is stored."]),
      ]
    ),
    ""
  )

  push("## 4. External dependencies", "")
  push("State is what the code does without credentials; whether Railway or Cloudflare holds them today is not in the code and is not published here.", "")
  const sandboxNote = (id: string) => {
    const p = PROVIDERS.find((x) => x.id === id)
    return p ? `${p.implementation ?? p.integration}; modes ${p.modes.join(", ")}; refunds ${p.supports.refunds ? "yes" : "no"}${p.checkout_blocked_modes ? `; blocked: ${Object.keys(p.checkout_blocked_modes).join(", ")}` : ""}` : ""
  }
  const statuses = customerAuthStatus(PROD, null)
  const extState: Record<string, string> = {
    erp_gateway: `${erpGatewayConfig(PROD) ? "configured" : "not configured"} by default; implemented; erp_sync ${onOff(featureEnabled("erp_sync", PROD))}`,
    tap: `${sandboxNote("tap")}; subscription billing mode ${tapBillingConfig(PROD).mode ?? "none"}, charging live ${SUBSCRIPTION_CHARGING_LIVE}`,
    benefit: sandboxNote("benefit"),
    credimax: sandboxNote("credimax"),
    firebase: `shopper phone ${statuses.phone.status}${statuses.phone.reason ? ` (${statuses.phone.reason})` : ""}; SMS activation ${PHONE_SMS_DEFAULTS.sms_enabled ? "on" : "off"} by default`,
    google_apple: `Google ${statuses.google.status}${statuses.google.reason ? ` (${statuses.google.reason})` : ""}; Apple ${statuses.apple.status}${statuses.apple.reason ? ` (${statuses.apple.reason})` : ""}`,
    cloudflare_domains: "partial: ownership check only without credentials",
    email: `provider ${emailProvider(PROD) ?? "none"} by default; without one, production refuses to send`,
    apns: "implemented; on when all four variables are set",
    claude: `native AI ${onOff(nativeAiEnabled(PROD))} by default; live calls refused in production without owner approval`,
    edge_registry: "implemented; on when the key is set, limited by the policy budget (default 0)",
    bh_locator: "off by default",
    r2_media_backup: "implemented; set per deployment",
  }
  push(table(["Dependency", "Party", "Credentials (names only)", "State in code", "What must be true"], EXTERNAL.map((x) => [x.id, x.party, x.credentials.join(", "), extState[x.id] ?? "", x.needs])), "")

  push("## 5. Scheduled jobs", "")
  push("Read from `src/jobs/*.ts`. A production runtime ignores `SEDRA_DISABLE_SCHEDULED_JOBS`, so these always run; the last column says what each does when its feature is off or unconfigured. Last run and status are at `GET /foulad/health` (jobs).", "")
  push(table(["Job", "Schedule (cron, UTC)", "Gate"], scanJobs().map((j) => [code(j.name), code(j.schedule), JOB_GATES[j.name] ?? "unclassified"])), "")

  push("## 6. Business modules, plans and entitlements", "")
  push("Plans are database rows (versioned, assigned per business) and are not in the code; the catalogue below is what a plan can grant. Unset values apply when a plan version does not set the key.", "")
  const cat = entitlementCatalog()
  push(
    table(
      ["Key", "Kind", "Availability", "Enforcement", "Unset in a plan", "Depends on", "Capabilities gated"],
      cat.map((d) => {
        const mod = MODULES.find((m) => `modules.${m.id}` === d.key)
        const unset = d.kind === "feature" ? (FEATURE_UNSET_VALUES[d.key.slice(9)] === true ? "included" : "not included") : d.kind === "limit" ? (d.default_value !== undefined ? `${d.default_value} ${d.unit ?? ""}`.trim() : "unlimited") : "per business"
        return [code(d.key), d.kind, `${d.availability}${d.beta ? " (beta)" : ""}`, d.enforcement, unset, d.depends_on.join(", ") || "-", mod ? mod.capabilities.join(" ") || "-" : "-"]
      })
    ),
    ""
  )

  push("## 7. Capabilities", "")
  const perModule = new Map<string, { n: number; people: number; approval: number }>()
  for (const c of caps) {
    const m = c.platformOnly ? "(platform administration)" : moduleOfCapability(c.name)?.id ?? "(no module gate)"
    const row = perModule.get(m) ?? { n: 0, people: 0, approval: 0 }
    row.n++
    if (c.humanOnly) row.people++
    if (c.humanApproval || c.action === "sensitive") row.approval++
    perModule.set(m, row)
  }
  push(`${caps.length} capabilities are registered (${caps.filter((c) => c.platformOnly).length} platform-only). Counts by gating module; the per-capability table is [mcp-coverage.md](mcp-coverage.md).`, "")
  push(table(["Module gate", "Capabilities", "People only", "Approval or proposal for AI"], [...perModule.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([m, v]) => [m, String(v.n), String(v.people), String(v.approval)])), "")

  push("## 8. HTTP routes", "")
  const routes = scanRoutes()
  const byPrefix = new Map<string, number>()
  for (const r of routes) {
    const p = r.path.split("/").slice(1, 3).join("/")
    byPrefix.set(p, (byPrefix.get(p) ?? 0) + 1)
  }
  push(`${routes.length} route files under \`src/api\`. Counts by prefix first; the full list follows.`, "")
  push(table(["Prefix", "Route files"], [...byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, n]) => [code("/" + p), String(n)])), "")
  push("<details><summary>All routes</summary>", "", ...routes.map((r) => `- ${code(r.path)} ${r.methods.join(", ")}`), "", "</details>", "")

  push("## 9. Environment variable inventory", "")
  push(`${nameList.length} names found by scanning the source. Names classified as not environment variables: ${Object.keys(NOT_ENV).sort().map(code).join(", ")}.`, "")
  push(
    table(
      ["Variable", "Area", "Kind", "Code default", "Who can change", "Note"],
      nameList
        .filter((n) => ENV[n])
        .map((n) => [code(n), ENV[n]!.area, ENV[n]!.kind, PROBES[n]?.() ?? DECLARED_DEFAULTS[n]?.value ?? "unset", ENV[n]!.who, ENV[n]!.note])
    ),
    ""
  )

  push("## 10. Preserved from retired draft PR #203", "")
  push(
    "PR #203 (`chore/production-capability-registry`, head `aa300c6fb7`) was read at `c527c61878` on 2026-12-03 and predates enable by default (#246) and the guest checkout prohibition (2026-12-04). It is closed in favour of this generated registry. Its prose tables are not kept: everything the code can answer is above. What follows is the public part of the information that code cannot give, with its source. Items marked Superseded are overtaken by current code and are kept for history only.",
    ""
  )
  push("### Owner decisions and requirements", "", preservedList(DECISIONS_203), "")
  push("### Known limitations", "", preservedList(LIMITATIONS), "")
  push("The dated production snapshot (which variables and Worker settings Railway and Cloudflare held), the ordered owner actions and the earlier readiness gaps were read from #203 on 2026-12-03 and are deliberately not published here: this repository is public. They are kept in the private sfoulad/sedra-internal-contracts repository.", "")

  return L.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}

/** Writes the registry (used by `npm run docs:registry`). */
export function writeRegistry(): void {
  fs.writeFileSync(REGISTRY_DOC, renderRegistry())
}

export { withEnv }
