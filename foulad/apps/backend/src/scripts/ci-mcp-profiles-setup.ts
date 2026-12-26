import crypto from "crypto"
import fs from "fs"
import type { ExecArgs } from "@medusajs/framework/types"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import "../lib/foulad/capabilities"
import { createConnection, redeemConnectCode } from "../lib/foulad/ai-connections"
import { issueApiClient } from "../lib/foulad/api-clients"
import { issueSession } from "../lib/foulad/app-auth"
import { GRANTABLE_SCOPES, type Actor } from "../lib/foulad/authz"
import { invoke } from "../lib/foulad/pipeline"
import { setModule } from "../lib/foulad/business-modules"
import { ensureErpBusiness, setErpProvisioningState } from "../lib/foulad/erp/business"
import { provisionTenant } from "../lib/foulad/provision"
import { BUSINESS_MODULE } from "../modules/business"
import { TENANT_MODULE } from "../modules/tenant"
import { refusal } from "./ci-platform-admin-session"

/**
 * Synthetic businesses and AI connection profiles for tools/e2e/mcp-profile-acceptance.mjs.
 *
 *   NODE_ENV=development MCP_PROFILES_OUTPUT=/tmp/mcp-profiles.json npx medusa exec ./src/scripts/ci-mcp-profiles-setup.ts
 *
 * Every run creates new businesses with fictional data, one per profile, so a profile never sees another's records.
 * Refuses the same environments as ci-platform-admin-session.ts (only a local or CI database). Credentials and the
 * owner session go only into the output file (mode 0600) and are never printed.
 */
export const PROFILES = {
  read_only: { connect: "read_only" as const },
  catalogue_inventory: { role: "manager", scopes: ["platform:read", "catalog:read", "catalog:write", "inventory:read", "inventory:write"] },
  operations: { role: "operator", scopes: ["platform:read", "catalog:read", "inventory:read", "orders:read", "orders:write", "bookings:read", "bookings:write", "customers:read", "operations:read"] },
  finance_proposals: { role: "viewer", scopes: ["platform:read", "orders:read", "orders:write", "reports:read"] },
  restricted_role: { role: "viewer", scopes: GRANTABLE_SCOPES.filter((s) => s !== "payments:sensitive") },
  revoked: { connect: "assistant" as const },
}
/** Identical credentials per scoped profile, so the per-credential write rate limit is never the thing under test. */
const CREDENTIALS = 16

export default async function ciMcpProfilesSetup({ container }: ExecArgs) {
  const why = refusal()
  if (why) throw new Error(`Refusing to create synthetic MCP profiles: ${why}`)
  const out = process.env.MCP_PROFILES_OUTPUT || ".mcp-profiles.json"
  const run = crypto.randomBytes(3).toString("hex")
  const tenants: any = container.resolve(TENANT_MODULE)
  const business: any = container.resolve(BUSINESS_MODULE)
  const profiles: Record<string, any> = {}

  for (const [key, spec] of Object.entries(PROFILES) as [string, any][]) {
    const handle = `qa-ai-${key.replace(/_/g, "-")}-${run}`
    const { tenant } = await provisionTenant(container, { handle, name: `QA AI ${key} ${run}` })
    for (const feature of ["features.ai_integrations", "features.website_publishing", "features.erp_accounting"]) {
      await business.createEntitlementOverrides({ tenant_id: tenant.id, key: feature, value: true, reason: "synthetic acceptance", granted_by: "ci" })
    }
    // Flagged as a test business with a ready ledger, so finance tools reach their own rules. The ERP gateway address the
    // server is given is a closed local port: nothing can be delivered anywhere.
    await tenants.updateTenants({ id: tenant.id, settings: { ...(tenant.settings ?? {}), test_business: true } })
    await ensureErpBusiness(container, tenant.id)
    await setErpProvisioningState(container, tenant.id, "provisioning")
    await setErpProvisioningState(container, tenant.id, "ready")
    const email = `owner-${handle}@example.test`
    const { result } = await createUsersWorkflow(container).run({ input: { users: [{ email }] } as any })
    const userId = result[0].id
    await tenants.createTenantMembers([{ tenant_id: tenant.id, actor_type: "user", actor_id: userId, role: "owner" }])
    const owner: Actor = { type: "user", id: userId, scopes: "*", platformAdmin: false, memberships: { [tenant.id]: "owner" } }
    await setModule(container, owner, tenant.id, "reservations", true)
    // A second owner only so that fixtures stay under the per-person write rate limit.
    const { result: helper } = await createUsersWorkflow(container).run({ input: { users: [{ email: `helper-${handle}@example.test` }] } as any })
    await tenants.createTenantMembers([{ tenant_id: tenant.id, actor_type: "user", actor_id: helper[0].id, role: "owner" }])

    const credentials: { id: string; token: string }[] = []
    if (spec.connect) {
      const c = await createConnection(container, owner, tenant.id, { name: `QA ${key}`, access: spec.connect, expires_in_days: 1 })
      const redeemed = await redeemConnectCode(container, c.connect_code, `QA ${key}`)
      credentials.push({ id: redeemed.api_client_id, token: redeemed.token })
    } else {
      for (let i = 0; i < CREDENTIALS; i++) {
        const r = await issueApiClient(container, owner, { name: `QA ${key} ${i}`, kind: "ai_assistant", preset: "custom", scopes: spec.scopes, tenants: [{ tenant: handle, role: spec.role }], expires_in_days: 1 } as any)
        credentials.push({ id: r.api_client.id, token: r.token })
      }
    }
    profiles[key] = {
      tenant: { id: tenant.id, handle },
      owner_session: (await issueSession(container, userId, "email")).access_token,
      credentials,
      fixtures: await fixtures(container, [owner, { ...owner, id: helper[0].id }], handle),
    }
  }
  fs.writeFileSync(out, JSON.stringify({ run, profiles }), { mode: 0o600 })
}

/** Fictional records made through the same capabilities the app uses. A fixture that cannot be made is left null. */
async function fixtures(container: any, owners: Actor[], tenant: string) {
  const errors: string[] = []
  let n = 0
  const call = async (capability: string, input: Record<string, unknown>): Promise<any> => {
    n++
    const r = await invoke(container, owners[n % owners.length], { capability, tenant, input, idempotency_key: `fixture-${tenant}-${n}` }, { channel: "rest" })
    if (!r.ok) {
      errors.push(`${capability}: ${r.error?.code}: ${r.error?.message}`)
      return null
    }
    return r.data
  }
  const f: Record<string, any> = {}
  f.category = (await call("catalog.categories.create", { name: "QA category" }))?.id
  const product = async (title: string) => call("catalog.products.create", { title, status: "published", variants: [{ title: "Default", price: 5, initial_stock: 50 }] })
  const main = await product("QA main product")
  f.product = main?.id
  f.variant = main?.variants?.[0]?.id
  f.product_to_delete = (await product("QA product to delete"))?.id
  f.extra_variant = (await call("catalog.variants.create", { product_id: f.product, title: "Second", price: 6 }))?.id
  f.location = (await call("inventory.stock_locations.list", {}))?.[0]?.id
  f.promotion = (await call("promotions.create", { code: `QA${crypto.randomBytes(3).toString("hex").toUpperCase()}`, type: "percentage", value: 5 }))?.id
  f.delivery_option = (await call("delivery.options.create", { kind: "delivery", name: "QA delivery", amount: 1 }))?.option?.id
  f.customer = (await call("customers.business.create", { business: { company_name: "QA Trading (synthetic)" } }))?.customer_id

  const order = async () => {
    const o = await call("orders.create", { customer_id: f.customer, items: [{ variant_id: f.variant, quantity: 1 }] })
    return o?.id ?? o?.order?.id ?? o?.order_id
  }
  f.order_to_accept = await order()
  f.order_to_prepare = await order()
  await call("orders.accept", { order_id: f.order_to_prepare })
  f.order_to_ready = await order()
  await call("orders.accept", { order_id: f.order_to_ready })
  await call("orders.prepare", { order_id: f.order_to_ready })
  f.order_to_cancel = await order()
  f.order = await order()

  const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "00:00", end_time: "23:59" }))
  f.booking_location = (await call("bookings.locations.upsert", { name: "QA studio" }))?.id
  f.booking_service = (await call("bookings.services.upsert", { name: "QA service", price: 5, duration_min: 30, location_ids: [f.booking_location] }))?.id
  f.booking_staff = (await call("bookings.staff.upsert", { display_name: "QA staff", location_ids: [f.booking_location] }))?.id
  await call("bookings.schedule.set", { owner_type: "location", owner_id: f.booking_location, hours })
  await call("bookings.schedule.set", { owner_type: "staff", owner_id: f.booking_staff, location_id: f.booking_location, hours })
  const day = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10)
  let slot = 0
  const hold = async () => {
    const starts_at = `${day}T${String(6 + slot++).padStart(2, "0")}:00:00+03:00`
    const h = await call("bookings.hold", { service_id: f.booking_service, location_id: f.booking_location, staff_id: f.booking_staff, starts_at, customer_id: f.customer })
    return h?.id ?? h?.booking?.id
  }
  f.hold_slot = `${day}T20:00:00+03:00`
  f.booking_to_confirm = await hold()
  const confirmed = async () => {
    const id = await hold()
    await call("bookings.confirm", { id, accept_policy: true })
    return id
  }
  f.booking_to_check_in = await confirmed()
  f.booking_to_start = await confirmed()
  await call("bookings.check_in", { id: f.booking_to_start })
  f.booking_to_complete = await confirmed()
  await call("bookings.check_in", { id: f.booking_to_complete })
  await call("bookings.start", { id: f.booking_to_complete })
  f.booking = await confirmed()

  f.quotation = (await call("finance.quotations.save", { customer_name: "QA Trading (synthetic)", valid_until: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), lines: [{ description: "QA line", qty: 1, price: 5 }] }))?.quotation?.id
  f.expense = (await call("finance.expenses.create", { date: new Date().toISOString().slice(0, 10), amount: 3, category: "utilities", payment_method: "cash" }))?.expense?.id
  f.errors = errors
  return f
}
