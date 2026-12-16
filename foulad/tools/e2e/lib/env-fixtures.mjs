/**
 * The suites' fixture object ("S"), built at run time.
 *
 * Production acceptance (GitHub Actions, environment `production-qa`) passes every value as an environment
 * variable, so no secrets file exists anywhere, in or out of a repository:
 *   QA_PK_QA_SHOP, QA_PK_QA_MARKET, QA_PK_QA_SEDRA_APP_1 (optional)   storefront publishable keys of the permanent
 *                                         QA businesses (noqat and arab-backup are real businesses: never read)
 *   QA_OPERATOR_TOKEN                     API client: manager on qa-shop, all scopes except payments:sensitive
 *   QA_ISOLATION_READONLY_TOKEN, QA_FINANCE_TOKEN   optional (only acceptance.mjs and the MCP gateway tests read them)
 *   QA_REGION_QA_SHOP, QA_REGION_QA_MARKET           optional; otherwise read from /store/regions with the key
 * Without any QA_* variable it falls back to the local seed file (SECRETS, default ../../apps/backend/.seed-secrets.json).
 */
import fs from "node:fs"

const PK = { "qa-shop": "QA_PK_QA_SHOP", "qa-market": "QA_PK_QA_MARKET", "qa-sedra-app-1": "QA_PK_QA_SEDRA_APP_1" }
const REGION = { "qa-shop": "QA_REGION_QA_SHOP", "qa-market": "QA_REGION_QA_MARKET" }
const CLIENTS = { operator: "QA_OPERATOR_TOKEN", isolation_readonly: "QA_ISOLATION_READONLY_TOKEN", finance: "QA_FINANCE_TOKEN" }
// Fixed test identities from the seed (reserved test domains; not secrets).
const VENDORS = { "qa-vendor-a": { owner_email: "owner@qa-vendor-a.example.com" }, "qa-vendor-b": { owner_email: "owner@qa-vendor-b.example.com" } }

export const fixturesFromEnv = (env = process.env) => Object.values({ ...PK, ...CLIENTS }).some((k) => !!env[k])

async function regionOf(base, pk) {
  try {
    const r = await fetch(`${base}/store/regions?limit=1`, { headers: { "x-publishable-api-key": pk } })
    const j = await r.json().catch(() => null)
    return j?.regions?.[0]?.id ?? null
  } catch {
    return null
  }
}

export async function loadFixtures({ env = process.env, defaultFile = "../../apps/backend/.seed-secrets.json" } = {}) {
  if (!fixturesFromEnv(env)) return JSON.parse(fs.readFileSync(env.SECRETS || defaultFile, "utf8"))
  const base = String(env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
  const S = { tenants: {}, api_clients: {}, vendors: VENDORS }
  for (const [handle, k] of Object.entries(PK)) {
    if (!env[k]) continue
    S.tenants[handle] = { publishable_key: env[k], region_id: env[REGION[handle]] || (REGION[handle] ? await regionOf(base, env[k]) : null) }
  }
  for (const [name, k] of Object.entries(CLIENTS)) if (env[k]) S.api_clients[name] = { token: env[k] }
  return S
}
