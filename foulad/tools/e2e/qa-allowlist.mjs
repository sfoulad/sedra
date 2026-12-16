/**
 * The one allowlist every automated suite shares (owner decision 2026-11-30).
 *
 * PERMANENT_QA_BUSINESSES are the ONLY businesses automated suites may write to: qa-shop, qa-market and
 * qa-sedra-app-1 (the second single-mode business; Sedra-App's QA business). Everything else is treated as real.
 *
 * REAL_BUSINESSES are real Foulad businesses and the Sedra Marketplace. noqat and arab-backup are REAL businesses
 * (owner decision 2026-11-30): no suite uses them any more, not even for reads. A real business may at most be read
 * through public, unauthenticated storefront GETs (publishable key); never written, and never touched from a QA
 * session (an Authorization header).
 *
 * QA_ISOLATION_PROBE is a reserved handle that can never be created (Core refuses it): negative isolation probes use
 * it instead of a real business handle.
 *
 * Enforcement: guardSecrets() also installs a fetch guard (installWriteGuard) for the suite's BASE_URL, so a write
 * the suite would send to a non-QA business is refused in the suite before it reaches the network.
 * QA classification in the backend uses settings.test_business plus Core's own permanent QA list, never these handles.
 */
export const PERMANENT_QA_BUSINESSES = Object.freeze(["qa-shop", "qa-market", "qa-sedra-app-1"])
/** qa-sedra-app-1 by id in production (Sedra-App's business); locally the seed creates it under a fresh id. */
export const PERMANENT_QA_IDS = Object.freeze(["ten_01M8H7213HZ8F8QN21A9WFA61M"])
/** The second single-mode QA business: isolation partner (no grants for the operator key). */
export const QA_PARTNER = "qa-sedra-app-1"
export const QA_ISOLATION_PROBE = "qa-isolation-probe"
/** Real Foulad businesses that earlier suites used by mistake. Never used again, locally or in production. */
export const FORMER_SUITE_BUSINESSES = Object.freeze(["noqat", "arab-backup"])
export const REAL_BUSINESSES = Object.freeze(["foulad-market", "foulad-store", "midad-store", ...FORMER_SUITE_BUSINESSES])
/** Kept for older imports: the businesses suites may write to are exactly the permanent QA businesses. */
export const TEST_BUSINESSES = PERMANENT_QA_BUSINESSES
/** Created and flagged by qa-fixtures.mjs (qa-sedra-app-1 belongs to Sedra-App and is never created by a suite). */
export const QA_FIXTURE_BUSINESSES = Object.freeze(["qa-shop", "qa-market"])

export const isRealBusiness = (handle) => REAL_BUSINESSES.includes(handle)
export const isPermanentQaBusiness = (ref) => PERMANENT_QA_BUSINESSES.includes(ref) || PERMANENT_QA_IDS.includes(ref)
export const isTestBusinessHandle = (handle) => isPermanentQaBusiness(handle)

/** Businesses a secrets file may list against a non-local (production) target: the permanent QA businesses only. */
export const SECRETS_ALLOWED = Object.freeze([...PERMANENT_QA_BUSINESSES])

/** A loopback target, decided on the parsed hostname (a prefix test would accept http://localhost:x@evil.example/). */
export const isLocalBase = (base) => {
  try {
    const u = new URL(String(base ?? ""))
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
  } catch { return false }
}

/**
 * Refuses to run when the secrets file could lead a suite to write to a real business: foulad-store, noqat and
 * arab-backup are never allowed; against a non-local target only the permanent QA businesses (plus a real business
 * the suite reads through public storefront GETs only, `readOnlyReal`) may be listed. Also installs the write guard.
 */
export function guardSecrets(S, { local, readOnlyReal = [] }) {
  const listed = Object.keys(S?.tenants ?? {})
  if (listed.includes("foulad-store")) { console.error("Refusing: foulad-store is a real merchant and must never be used by test suites. Use qa-shop."); process.exit(2) }
  const former = listed.filter((h) => FORMER_SUITE_BUSINESSES.includes(h))
  if (former.length) { console.error(`Refusing: ${former.join(", ")} are real businesses (owner decision 2026-11-30). Use qa-shop, qa-market or qa-sedra-app-1.`); process.exit(2) }
  const allowed = [...SECRETS_ALLOWED, ...readOnlyReal.filter((h) => isRealBusiness(h) && h !== "foulad-store" && !FORMER_SUITE_BUSINESSES.includes(h))]
  const unknown = listed.filter((h) => !allowed.includes(h))
  if (!local && unknown.length) { console.error(`Refusing: secrets file lists non-QA businesses: ${unknown.join(", ")}`); process.exit(2) }
  installWriteGuard({ S })
}

/** Throws before any write to a business that is not a permanent QA business. */
export function assertWritable(ref, { created } = {}) {
  if (created?.has?.(ref)) return
  if (!isPermanentQaBusiness(ref)) throw new Error(`Refusing to write to ${ref}: suites write only to the permanent QA businesses (${PERMANENT_QA_BUSINESSES.join(", ")})`)
}

const READ = new Set(["GET", "HEAD", "OPTIONS"])
const PATH_REFS = [/^\/sedra\/app\/businesses\/([^/?#]+)/, /^\/sedra\/app\/admin\/tenants\/([^/?#]+)/, /^\/sedra\/app\/admin\/billing\/accounts\/([^/?#]+)/]
const BODY_REFS = ["tenant", "tenant_id", "marketplace"]

/** Every business a request names: path segment, body fields (tenant, tenant_id, marketplace) or a publishable key. */
export function businessRefs({ path, body, pk }, pkHandles = {}) {
  const refs = []
  const p = String(path ?? "").split("?")[0]
  for (const re of PATH_REFS) { const m = re.exec(p); if (m) refs.push(decodeURIComponent(m[1])) }
  let b = body
  if (typeof b === "string") { try { b = JSON.parse(b) } catch { b = null } }
  // Top level, `input` (invoke), nested `tenants[]` (credential issuance) and MCP JSON-RPC `params` / `params.arguments`.
  const scan = (o, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 3) return
    if (Array.isArray(o)) { for (const x of o) scan(x, depth + 1); return }
    for (const k of BODY_REFS) if (typeof o[k] === "string" && o[k]) refs.push(o[k])
    for (const k of ["tenants", "input", "params", "arguments"]) if (o[k] && typeof o[k] === "object") scan(o[k], depth + 1)
  }
  scan(b)
  if (pk) refs.push(pkHandles[pk] ?? `unknown publishable key ${String(pk).slice(0, 6)}…`)
  return [...new Set(refs)]
}

/**
 * The decision the fetch guard applies (pure; exported for tests). Returns null when allowed, else the reason.
 * - Non-local target: a write may only name permanent QA businesses (or one this run created and registered); any
 *   request with a session (Authorization) that names a real business is refused, reads included.
 * - Local target (synthetic seed): writes to foulad-store and to the former suite businesses are refused; the local
 *   platform-admin checks may still probe the synthetic Sedra Marketplace.
 */
export function refusal({ method = "GET", path, body, pk, authorized = false }, { local, pkHandles = {}, created = new Set() } = {}) {
  const write = !READ.has(String(method).toUpperCase())
  for (const ref of businessRefs({ path, body, pk }, pkHandles)) {
    if (created.has(ref) || isPermanentQaBusiness(ref)) continue
    if (ref === QA_ISOLATION_PROBE) continue // reserved by Core: it can never exist, so a probe can never land anywhere
    if (FORMER_SUITE_BUSINESSES.includes(ref) || ref === "foulad-store") return `${ref} is a real business; suites never use it`
    if (local) continue
    if (write) return `write to ${ref}, which is not a permanent QA business`
    if (authorized && isRealBusiness(ref)) return `session request to the real business ${ref} (real businesses: public storefront GETs only)`
  }
  return null
}

let installed = null
/** Wraps globalThis.fetch for requests to BASE_URL (and `also`); refusals throw before anything is sent. Idempotent. */
export function installWriteGuard({ S, base = process.env.BASE_URL || "http://localhost:9000", also = [] } = {}) {
  // `also`: further origins to guard, e.g. the MCP gateway (its JSON-RPC params name businesses too).
  const origins = new Set([base, ...also].map((u) => { try { return new URL(u).origin } catch { return null } }).filter(Boolean))
  const pkHandles = Object.fromEntries(Object.entries(S?.tenants ?? {}).filter(([, t]) => t?.publishable_key).map(([h, t]) => [t.publishable_key, h]))
  if (installed) { Object.assign(installed.pkHandles, pkHandles); return installed }
  const state = { local: isLocalBase(base), pkHandles, created: new Set() }
  const real = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    let u = null
    try { u = new URL(url) } catch {}
    if (u && origins.has(u.origin)) {
      const h = new Headers(init.headers ?? {})
      const why = refusal({ method: init.method ?? "GET", path: u.pathname, body: init.body, pk: h.get("x-publishable-api-key"), authorized: h.has("authorization") }, state)
      if (why) throw new Error(`qa-allowlist refused ${init.method ?? "GET"} ${u.pathname}: ${why}`)
    }
    return real(input, init)
  }
  installed = state
  return state
}

/**
 * Records the tenant id Core reported for a permanent QA business (by handle), so a write that names the business by
 * its id (e.g. { tenant_id }) is allowed like its handle. Only a permanent QA handle can be registered.
 */
export function allowPermanentQaId(handle, id) {
  if (!installed) throw new Error("installWriteGuard() first")
  if (!PERMANENT_QA_BUSINESSES.includes(handle)) throw new Error(`${handle} is not a permanent QA business`)
  if (typeof id !== "string" || !/^ten_[0-9A-Z]{26}$/.test(id)) throw new Error(`not a tenant id: ${id}`)
  installed.created.add(id)
}

/** A suite that created a business this run (e.g. a fixture under a qa- handle) may write to it. */
export function allowCreatedBusiness(ref) {
  if (!installed) throw new Error("installWriteGuard() first")
  if (isRealBusiness(ref)) throw new Error(`${ref} is a real business`)
  installed.created.add(ref)
}
