import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { FouladError } from "../errors"
import { countryOf, getPolicy } from "./policy"
import { kvIncr } from "./kv"
import { isLocalDevelopment } from "../runtime-env"

/**
 * Sedra Business Registry: provider-independent, on-demand lookups of official business registrations.
 *
 * A provider adapts one official registry (Bahrain: Sijilat). Results are cached with a timestamp and source
 * attribution; Sedra never copies or crawls a registry. Providers must use authorized access only: no CAPTCHA
 * bypass, no reverse-engineered private endpoints, no circumvention of authentication or usage terms.
 *
 * Bahrain status (2026-11-29): Sijilat publishes no API, open dataset or third-party integration programme that we
 * could find; the public website is a human search page. The only automated route seen (a private backend used by
 * the website's own scripts) is not authorized access and is NOT used. The bh_sijilat provider therefore runs in
 * "manual" mode: lookups return manual_only with the official search link, and verification goes to manual review
 * with the registration certificate. When MOIC/iGA grant authorized machine access, implement fetchRegistration in
 * a provider and set SEDRA_REGISTRY_BH_SIJILAT=authorized; nothing else changes.
 */
type C = any
const svc = (c: C) => c.resolve(ONBOARDING_MODULE)

export type RegistryRecord = {
  registration_number: string
  branch_number: string | null
  name_en: string | null
  name_ar: string | null
  status: "active" | "inactive" | "expired" | "cancelled" | "suspended" | "unknown"
  status_label: string | null
  registered_at: string | null
  expires_at: string | null
  legal_entity_type: string | null
  activities: Array<{ code: string | null; name: string }>
  address: string | null
  official_reference: string | null
  /** People listed as owners/partners/signatories, only when the registry exposes them under its terms. */
  listed_people?: Array<{ name: string; role: string }>
}
export type LookupOutcome = "found" | "not_found" | "unavailable" | "manual_only"
export type LookupResult = {
  outcome: LookupOutcome
  records: RegistryRecord[]
  source: { provider: string; name: string; url: string | null; mode: "authorized_api" | "manual" }
  fetched_at: string
  cached: boolean
  message: string
}

export interface RegistryProvider {
  id: string
  name: string
  country: string
  publicUrl: string | null
  /** "authorized" only when Sedra has documented, permitted machine access to the registry. */
  mode(): "authorized_api" | "manual"
  fetchRegistration?(registration: string, branch: string | null): Promise<{ outcome: "found" | "not_found"; records: RegistryRecord[] }>
  /** Configured and switched on (keys present and the owner enabled it). */
  enabled?(): boolean
  /** Provider units (credits) charged per live call; 0 for free/manual. */
  unitCost?: number
  /** Remaining provider balance, when the provider offers a free balance check. */
  balance?(): Promise<number | null>
}

const providers = new Map<string, RegistryProvider>()
/** Units charged per live call. A provider that does not declare its cost is treated as paid (fail closed). */
const unitCostOf = (p: RegistryProvider) => p.unitCost ?? 1
export function registerRegistryProvider(p: RegistryProvider) { providers.set(p.id, p) }
export const registryProvider = (id: string) => providers.get(id)

registerRegistryProvider({
  id: "bh_sijilat",
  name: "Sijilat (Ministry of Industry and Commerce, Kingdom of Bahrain)",
  country: "bh",
  publicUrl: "https://www.sijilat.bh/",
  mode: () => (process.env.SEDRA_REGISTRY_BH_SIJILAT === "authorized" ? "authorized_api" : "manual"),
})

/** Test-only provider (local and CI): deterministic fixtures for registration numbers 9900001-9900099. */
const TEST_FIXTURES: Record<string, Omit<RegistryRecord, "registration_number">[]> = {
  "9900001": [{ branch_number: "1", name_en: "QA Trading W.L.L.", name_ar: "كيو إيه للتجارة ذ.م.م", status: "active", status_label: "Active", registered_at: "2020-01-15", expires_at: "2027-01-15", legal_entity_type: "With Limited Liability Company", activities: [{ code: "4719", name: "Retail sale in non-specialized stores" }], address: "Manama", official_reference: "QA-9900001-1", listed_people: [{ name: "QA Owner", role: "owner", phone_e164: "+12025550101" } as any] }],
  "9900002": [{ branch_number: "1", name_en: "QA Expired Co", name_ar: null, status: "expired", status_label: "Expired", registered_at: "2015-03-01", expires_at: "2024-03-01", legal_entity_type: "Individual Establishment", activities: [{ code: "4719", name: "Retail sale" }], address: null, official_reference: "QA-9900002-1" }],
  "9900003": [
    { branch_number: "1", name_en: "QA Multi Branch", name_ar: null, status: "active", status_label: "Active", registered_at: "2019-05-01", expires_at: "2027-05-01", legal_entity_type: "Individual Establishment", activities: [{ code: "9602", name: "Hairdressing and other beauty treatment" }], address: "Riffa", official_reference: "QA-9900003-1" },
    { branch_number: "2", name_en: "QA Multi Branch", name_ar: null, status: "active", status_label: "Active", registered_at: "2021-05-01", expires_at: "2027-05-01", legal_entity_type: "Individual Establishment", activities: [{ code: "4719", name: "Retail sale" }], address: "Muharraq", official_reference: "QA-9900003-2" },
  ],
}
const testRegistryEnabled = () => isLocalDevelopment() || process.env.SEDRA_TEST_REGISTRY === "1"
registerRegistryProvider({
  id: "test_registry", name: "Sedra test registry (fictional data)", country: "bh", publicUrl: null, unitCost: 0,
  mode: () => "authorized_api",
  async fetchRegistration(reg, branch) {
    const rows = (TEST_FIXTURES[reg] ?? []).filter((r) => !branch || r.branch_number === branch)
    if (reg === "9900099") throw new Error("simulated registry outage")
    return rows.length ? { outcome: "found", records: rows.map((r) => ({ registration_number: reg, ...r })) } : { outcome: "not_found", records: [] }
  },
})
export const isTestRegistration = (reg: string) => /^99000\d{2}$/.test(reg)

/* ---------------------------------------------------------------- commercial and direct providers */

/**
 * Edge (edge.bh) CR Lookup: GET https://api.edge.bh/api/v1/services/cr/bh/lookup/{cr}?branch=&lang=EN, Bearer key.
 * 10 credits per lookup; 500 one-time free credits; balance at /credits/balance (free). Its terms (s.7) forbid
 * providing access to third parties without Edge's written consent. Owner approval (2026-11-29): QA registry testing
 * within the free allowance only; used only when EDGE_API_KEY is set AND policy registry_providers gives it a budget. Edge disclaims accuracy; results never prove authority.
 */
const EDGE_BASE = () => (process.env.EDGE_API_URL || "https://api.edge.bh/api/v1").replace(/\/$/, "")
/** Enabled when the key is configured (server-side only); the policy budget decides whether it is used. Kill switch: SEDRA_REGISTRY_EDGE=disabled. */
const edgeEnabled = () => !!process.env.EDGE_API_KEY && process.env.SEDRA_REGISTRY_EDGE !== "disabled"
/** Edge returns dates as DD/MM/YYYY; registry records carry ISO dates (YYYY-MM-DD) or null, never a guess. */
export function registryDate(v: unknown): string | null {
  const s = String(v ?? "").trim()
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s)
  if (dmy) {
    const [, d, m, y] = dmy
    const iso = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`
    const t = new Date(`${iso}T00:00:00Z`)
    return !isNaN(t.getTime()) && t.getUTCDate() === Number(d) ? iso : null
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s) && !isNaN(new Date(s).getTime())) return s.slice(0, 10)
  return null
}
const edgeStatus = (s: string | null | undefined): RegistryRecord["status"] => {
  const v = String(s ?? "").toLowerCase()
  return /^active|^عامل|^ساري/.test(v) ? "active" : /expir|منته|not renewing/.test(v) ? "expired" : /cancel|delet|شطب|ملغ/.test(v) ? "cancelled" : /suspend|موقوف/.test(v) ? "suspended" : v ? "inactive" : "unknown"
}
registerRegistryProvider({
  id: "edge_bh", name: "Edge CR Lookup (edge.bh, commercial data provider)", country: "bh", publicUrl: "https://www.sijilat.bh/", unitCost: 10,
  mode: () => (edgeEnabled() ? "authorized_api" : "manual"),
  enabled: edgeEnabled,
  async fetchRegistration(reg, branch) {
    const url = `${EDGE_BASE()}/services/cr/bh/lookup/${encodeURIComponent(reg)}?branch=${encodeURIComponent(branch ?? "1")}&lang=EN`
    const r = await fetch(url, { headers: { authorization: `Bearer ${process.env.EDGE_API_KEY}` }, signal: AbortSignal.timeout(8000) })
    if (r.status === 404) return { outcome: "not_found", records: [] }
    if (!r.ok) throw new Error(`edge ${r.status}`)
    const j: any = await r.json()
    const d = j?.data ?? j
    if (!d?.cr_number) return { outcome: "not_found", records: [] }
    const a = d.address ?? {}
    const people = [
      ...(d.shareholders ?? []).map((x: any) => ({ name: x.name_en || x.name_ar, role: "partner" })),
      ...(d.authorized_signatories ?? []).map((x: any) => ({ name: x.name_en || x.name_ar || x.name, role: "authorized_signatory" })),
    ].filter((x) => x.name)
    const main: RegistryRecord = {
      registration_number: String(d.cr_number), branch_number: d.branch_number != null ? String(d.branch_number) : branch, name_en: d.name_en ?? null, name_ar: d.name_ar ?? null,
      status: edgeStatus(d.status), status_label: d.status ?? null, registered_at: registryDate(d.registration_date), expires_at: registryDate(d.expiry_date), legal_entity_type: d.company_type ?? null,
      activities: (d.activities ?? []).map((x: any) => ({ code: x.isic4_code ?? x.code ?? null, name: x.name ?? x.description ?? "" })),
      address: [a.flat && `Flat ${a.flat}`, a.building && `Building ${a.building}`, a.road && `Road ${a.road}`, a.block && `Block ${a.block}`, a.area].filter(Boolean).join(", ") || null,
      official_reference: `${d.cr_number}-${d.branch_number ?? branch ?? 1}`, listed_people: people,
    }
    const others: RegistryRecord[] = branch ? [] : (d.branches ?? []).filter((b: any) => String(b.branch_number) !== String(main.branch_number)).map((b: any) => ({
      registration_number: String(b.cr_number ?? d.cr_number), branch_number: String(b.branch_number), name_en: b.name ?? null, name_ar: null, status: edgeStatus(b.status), status_label: b.status ?? null,
      registered_at: registryDate(b.registration_date), expires_at: registryDate(b.expiry_date), legal_entity_type: d.company_type ?? null, activities: [], address: null, official_reference: `${d.cr_number}-${b.branch_number}`,
    }))
    return { outcome: "found", records: [main, ...others] }
  },
  async balance() {
    const r = await fetch(`${EDGE_BASE()}/credits/balance`, { headers: { authorization: `Bearer ${process.env.EDGE_API_KEY}` }, signal: AbortSignal.timeout(5000) })
    const j: any = await r.json().catch(() => ({}))
    return typeof j?.balance === "number" ? j.balance : typeof j?.data?.balance === "number" ? j.data.balance : null
  },
})

/**
 * Sijilat.io (commercial business-intelligence service): no free plan (cheapest $79/month billed yearly; API access
 * on the $299/month plan, per its public pricing) and its API reference and terms are not public. The adapter slot is
 * registered but cannot be enabled until the owner approves a subscription AND its API contract and terms are reviewed.
 */
registerRegistryProvider({ id: "sijilat_io", name: "Sijilat.io (commercial data provider)", country: "bh", publicUrl: "https://www.sijilat.bh/", unitCost: 1, mode: () => "manual", enabled: () => false })

/** Manual verification: always available; the Sedra team checks the certificate. */
registerRegistryProvider({ id: "manual", name: "Manual verification by the Sedra team", country: "bh", publicUrl: "https://www.sijilat.bh/", unitCost: 0, mode: () => "manual", enabled: () => true })

/* ---------------------------------------------------------------- provider selection, usage and spending limits */

export type ProviderPolicy = { providers: string[]; daily_limit: number; monthly_unit_budget: number }
export const DEFAULT_PROVIDER_POLICY: Record<string, ProviderPolicy> = { bh_sijilat: { providers: ["sijilat_direct", "edge_bh", "manual"], daily_limit: 0, monthly_unit_budget: 0 } }

async function usage(c: C, providerId: string) {
  const s = svc(c)
  const now = new Date()
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const [, today] = await s.listAndCountRegistryLookups({ provider: providerId, fetched_at: { $gte: day } }, { take: 1 })
  const [, thisMonth] = await s.listAndCountRegistryLookups({ provider: providerId, fetched_at: { $gte: month } }, { take: 1 })
  return { today, this_month: thisMonth }
}

/** Picks the first enabled provider in the configured order whose daily limit and monthly budget allow a call. */
async function chooseProvider(c: C, registryId: string): Promise<{ p: RegistryProvider; blocked: string[] }> {
  const pol = (await getPolicy(c) as any).registry_providers?.[registryId] ?? DEFAULT_PROVIDER_POLICY[registryId] ?? { providers: [registryId, "manual"], daily_limit: 0, monthly_unit_budget: 0 }
  const blocked: string[] = []
  for (const id0 of pol.providers) {
    const id = id0 === "sijilat_direct" ? registryId : id0
    const p = providers.get(id)
    if (!p) continue
    if (id === "manual") return { p, blocked }
    if (p.enabled && !p.enabled()) continue
    if (!p.fetchRegistration || p.mode() !== "authorized_api") continue
    const cost = unitCostOf(p)
    if (cost > 0) {
      const u = await usage(c, id)
      if (pol.daily_limit <= 0 || u.today >= pol.daily_limit) { blocked.push(`${id}:daily_limit`); continue }
      if (pol.monthly_unit_budget <= 0 || (u.this_month + 1) * cost > pol.monthly_unit_budget) { blocked.push(`${id}:monthly_budget`); continue }
    }
    return { p, blocked }
  }
  return { p: providers.get("manual")!, blocked }
}

export async function registryUsage(c: C) {
  const pol = (await getPolicy(c) as any).registry_providers ?? DEFAULT_PROVIDER_POLICY
  const out: any[] = []
  for (const p of providers.values()) {
    if (p.id === "test_registry") continue
    const u = await usage(c, p.id)
    let balance: number | null = null
    if (p.balance && (!p.enabled || p.enabled())) balance = await p.balance().catch(() => null)
    out.push({ provider: p.id, name: p.name, enabled: p.enabled ? p.enabled() : p.mode() === "authorized_api", mode: p.mode(), unit_cost: unitCostOf(p), live_calls_today: u.today, live_calls_this_month: u.this_month, units_this_month: u.this_month * unitCostOf(p), provider_balance: balance })
  }
  return { policy: pol, providers: out, note: "Cached results are not counted. Nothing buys credits or subscriptions automatically; a provider stops being used when its daily limit or monthly budget is reached." }
}

function providerFor(registryId: string, registration: string) {
  if (isTestRegistration(registration) && testRegistryEnabled()) return providers.get("test_registry")!
  const p = providers.get(registryId)
  if (!p) throw new FouladError("conflict", "No business registry is configured for this licence type", { reason: "registry_not_configured" })
  return p
}

const FOUND_TTL_MS = 24 * 3600e3, MISS_TTL_MS = 3600e3, FAIL_TTL_MS = 5 * 60e3

/**
 * On-demand lookup (cached, rate-limited per account). Returns only what the registry publishes; never invents
 * results. outcome: found | not_found | unavailable (registry error; try later or continue with manual review) |
 * manual_only (no authorized automated access: verify with documents).
 */
export async function lookupRegistration(c: C, i: { country: string; licence_type: string; registration_number: string; branch_number?: string | null }, requestedBy: string | null, opts: { fresh?: boolean; live?: boolean; noPaid?: boolean } = {}): Promise<LookupResult> {
  const policy = await getPolicy(c)
  const country = countryOf(policy, i.country)
  if (!country) throw new FouladError("invalid_input", "This country is not supported", { reason: "country_not_supported" })
  const lt = country.licence_types.find((l) => l.key === i.licence_type && l.enabled)
  if (!lt) throw new FouladError("invalid_input", "Choose a supported licence type", { reason: "licence_type_not_supported" })
  const reg = String(i.registration_number ?? "").trim()
  if (!new RegExp(lt.number_pattern).test(reg)) throw new FouladError("invalid_input", "Enter the registration number as it appears on the certificate", { reason: "invalid_registration_number" })
  const branch = lt.branch && i.branch_number ? String(i.branch_number).trim() : null
  if (branch && !/^[0-9]{1,4}$/.test(branch)) throw new FouladError("invalid_input", "Enter a valid branch number", { reason: "invalid_branch_number" })
  if (!lt.registry) {
    return { outcome: "manual_only", records: [], source: { provider: "none", name: "No public registry for this licence type", url: null, mode: "manual" }, fetched_at: new Date().toISOString(), cached: false, message: "This licence is checked by the Sedra team from your documents." }
  }
  let p = providerFor(lt.registry, reg)
  let blocked: string[] = []
  if (p.id !== "test_registry") ({ p, blocked } = await chooseProvider(c, lt.registry))
  const source = { provider: p.id, name: p.name, url: p.publicUrl, mode: p.mode() }
  if (p.mode() !== "authorized_api" || !p.fetchRegistration) {
    return { outcome: "manual_only", records: [], source: { ...source, url: officialRegistryUrl(lt.registry) ?? source.url }, fetched_at: new Date().toISOString(), cached: false, ...(blocked.length ? { limited_by: blocked } : {}), message: "Automatic registry checks are not available for this registry yet. Your registration will be checked by the Sedra team from your certificate. You can view your record on the official registry website." }
  }
  const s = svc(c)
  // Test identities and test businesses never consume paid provider units: cached results only, else manual review.
  const noPaid = opts.noPaid === true && unitCostOf(p) > 0
  if (!opts.fresh || noPaid) {
    const [hit] = await s.listRegistryLookups({ country_code: country.code, registration_number: reg, branch_number: branch, provider: p.id }, { take: 1, order: { fetched_at: "DESC" } })
    if (hit && new Date(hit.expires_at).getTime() > Date.now()) {
      return { outcome: hit.outcome, records: hit.result?.records ?? [], source, fetched_at: new Date(hit.fetched_at).toISOString(), cached: true, message: messageFor(hit.outcome) }
    }
  }
  if (noPaid) {
    return { outcome: "manual_only", records: [], source: { ...source, mode: "manual", url: officialRegistryUrl(lt.registry) ?? source.url }, fetched_at: new Date().toISOString(), cached: false, limited_by: ["test_identity:no_paid_lookups"], message: "Test businesses are checked from cached registry results or manually; no paid registry lookup is made." } as any
  }
  // Paid providers: live calls only when authorized (reviewer decisions, scheduled rechecks) unless policy opens them.
  if (unitCostOf(p) > 0 && !opts.live && policy.registry_live_lookups !== "everyone") {
    return { outcome: "manual_only", records: [], source: { ...source, mode: "manual", url: officialRegistryUrl(lt.registry) ?? source.url }, fetched_at: new Date().toISOString(), cached: false, limited_by: ["live_lookups:reviewers_only"], message: "Your registration will be checked by the Sedra team during review. You can view your record on the official registry website." } as any
  }
  if (requestedBy && (await kvIncr(c, `sedra:registry:${requestedBy}`, 3600)) > 30) throw new FouladError("rate_limited", "Too many registry lookups. Try again later.", { reason: "registry_rate_limited", retry_after_ms: 3600e3 })
  let outcome: LookupOutcome, records: RegistryRecord[] = []
  try {
    const r = await p.fetchRegistration(reg, branch)
    outcome = r.outcome
    records = r.records
  } catch {
    outcome = "unavailable"
  }
  const now = new Date()
  const ttl = outcome === "found" ? FOUND_TTL_MS : outcome === "not_found" ? MISS_TTL_MS : FAIL_TTL_MS
  await s.createRegistryLookups({ country_code: country.code, registration_number: reg, branch_number: branch, provider: p.id, outcome, result: { records }, fetched_at: now, expires_at: new Date(now.getTime() + ttl), requested_by: requestedBy })
  return { outcome, records, source, fetched_at: now.toISOString(), cached: false, message: messageFor(outcome) }
}

function messageFor(o: LookupOutcome) {
  return o === "found" ? "Registration found in the official registry."
    : o === "not_found" ? "No registration with this number was found. Check the number and branch."
      : o === "unavailable" ? "The registry could not be reached. Try again later, or continue and the Sedra team will check your documents."
        : "Checked by the Sedra team from your documents."
}

/** Official registry link for a registration (for people to open themselves). */
export function officialRegistryUrl(registryId: string | null | undefined) {
  if (!registryId) return null
  return providers.get(registryId)?.publicUrl ?? null
}
