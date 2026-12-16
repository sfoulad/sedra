import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../modules/tenant"
import { isProductionRuntime } from "../lib/foulad/runtime-env"
import { isTestEmail } from "../lib/foulad/test-accounts"

/**
 * Registered synthetic shoppers for the local QA businesses (qa-shop, qa-market).
 *
 *   NODE_ENV=development npx medusa exec ./src/scripts/qa-local-shoppers.ts      (after seed-demo)
 *
 * Shopper sign-in is phone, Apple or Google (passwords and email codes are retired), and phone needs a Firebase
 * project, so a local database cannot create a registered shopper through the public API. This script writes the
 * customer rows directly: has_account = true, a reserved test email address, a fictional phone number, linked to the
 * QA business the way POST /store/sedra/customers/link links a shopper. It creates NO sign-in identity and no
 * credential, so nobody can sign in as these customers; they exist so customer lists, customer detail, orders and
 * the platform directory have representative data. Idempotent (matched by email).
 *
 * Refuses to run in a production runtime, against a database that is not on this machine, and for any business that
 * is not a permanent QA fixture.
 */
const SHOPPERS: Array<{ tenant: string; email: string; first_name: string; last_name: string; phone: string }> = [
  { tenant: "qa-shop", email: "layla.hasan@qa-shopper.example.com", first_name: "Layla", last_name: "Hasan", phone: "+97335550101" },
  { tenant: "qa-shop", email: "yusuf.alansari@qa-shopper.example.com", first_name: "Yusuf", last_name: "Al Ansari", phone: "+97335550102" },
  { tenant: "qa-shop", email: "mariam.khalil@qa-shopper.example.com", first_name: "Mariam", last_name: "Khalil", phone: "+97335550103" },
  { tenant: "qa-market", email: "hessa.aljaber@qa-shopper.example.com", first_name: "Hessa", last_name: "Al Jaber", phone: "+97335550104" },
]
const QA_HANDLES = new Set(["qa-shop", "qa-market"])

export function refusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isProductionRuntime(env)) return "this is a production runtime (NODE_ENV, RAILWAY_* variables); the script is for local development only"
  let host = ""
  try { host = new URL(String(env.DATABASE_URL)).hostname } catch { return "DATABASE_URL is not a URL" }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return "DATABASE_URL is not a database on this machine"
  return null
}

export default async function qaLocalShoppers({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const why = refusal()
  if (why) throw new Error(`Refusing to create QA shoppers: ${why}`)
  const customers: any = container.resolve(Modules.CUSTOMER)
  const tenants: any = container.resolve(TENANT_MODULE)
  const link: any = container.resolve(ContainerRegistrationKeys.LINK)
  // Loaded here, not at import time, so the refusal rules above can be unit tested without the link definitions.
  const { TenantScope } = require("../lib/foulad/scope") as typeof import("../lib/foulad/scope")
  let created = 0
  for (const s of SHOPPERS) {
    if (!QA_HANDLES.has(s.tenant) || !isTestEmail(s.email)) throw new Error(`Refusing ${s.email} on ${s.tenant}: only reserved test addresses on permanent QA businesses`)
    const [tenant] = await tenants.listTenants({ handle: s.tenant }, { take: 1 })
    if (!tenant) throw new Error(`${s.tenant} does not exist; run seed:demo first`)
    if (tenant.settings?.test_business !== true) throw new Error(`${s.tenant} is not flagged as a test business`)
    let [c] = await customers.listCustomers({ email: s.email }, { take: 1 })
    if (!c) {
      c = await customers.createCustomers({ email: s.email, first_name: s.first_name, last_name: s.last_name, phone: s.phone, has_account: true, metadata: { sedra_qa_synthetic: true } })
      created++
    }
    if (!(await TenantScope.hasCustomer(container, tenant.id, c.id))) {
      await link.create({ foulad_tenant: { foulad_tenant_id: tenant.id }, [Modules.CUSTOMER]: { customer_id: c.id } })
    }
  }
  logger.info(`[sedra] QA shoppers ready: ${SHOPPERS.length} registered synthetic customers (${created} new); no sign-in identities created`)
}
