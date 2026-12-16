import fs from "fs"
import crypto from "crypto"
import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUserAccountWorkflow } from "@medusajs/medusa/core-flows"
import "../lib/foulad/capabilities"
import { invoke } from "../lib/foulad/pipeline"
import { provisionTenant, ensurePlatformBase } from "../lib/foulad/provision"
import { registerDevice, reconcileStock } from "../lib/foulad/devices"
import { actorFromUser } from "../lib/foulad/actor"
import { generateSecret } from "../lib/foulad/keys"
import { GRANTABLE_SCOPES, READ_ONLY_SCOPES } from "../lib/foulad/authz"
import { TENANT_MODULE } from "../modules/tenant"
import { DEVICE_MODULE } from "../modules/device"
import { DEMO_TENANTS, DEMO_MARKETPLACE, QA_MARKETPLACE, TEST_BUSINESS_HANDLES } from "./demo-data"
import { MARKETPLACE_MODULE } from "../modules/marketplace"
import { syncMarketplaceModule } from "../lib/foulad/business-modules"
import { TenantScope } from "../lib/foulad/scope"
import { isProductionRuntime } from "../lib/foulad/runtime-env"

const isProd = isProductionRuntime()
const MEDIA = (process.env.FOULAD_MEDIA_BASE_URL || "https://foulad-os-media.sameh-0d2.workers.dev").replace(/\/$/, "")
const OUT = process.env.FOULAD_SEED_OUTPUT || ".seed-secrets.json"

async function ensureUser(container: any, email: string, password: string | undefined, name: string) {
  const users = container.resolve(Modules.USER)
  const [existing] = await users.listUsers({ email })
  if (existing) return { user: existing, password: null as string | null }
  const pw = password || crypto.randomBytes(18).toString("base64url")
  const auth = container.resolve(Modules.AUTH)
  const { authIdentity, error } = await auth.register("emailpass", { body: { email, password: pw } } as any)
  if (error) throw new Error(`register ${email}: ${error}`)
  const { result } = await createUserAccountWorkflow(container).run({ input: { authIdentityId: authIdentity!.id, userData: { email, first_name: name.split(" ")[0], last_name: name.split(" ").slice(1).join(" ") || "" } } })
  return { user: result, password: password ? "(from env)" : pw }
}

/**
 * Idempotent demo seed. Every catalog write goes through the governed
 * capability pipeline as the platform admin (so the seed itself is audited
 * and replay-safe via idempotency keys).
 */
export default async function seedDemo({ container }: ExecArgs) {
  // Local development and CI only (owner decision 2026-11-30): the demo seed creates fixtures and credentials and must
  // never run against production, where it could seat test data on real businesses. Fails closed (runtime-env.ts).
  if (isProd) throw new Error("seed-demo is for local development and CI only; it refuses to run on a production runtime")
  // And only against a database on this machine (as ci-platform-admin-session.ts): never a remote (production) database.
  let dbHost = ""
  try { dbHost = new URL(String(process.env.DATABASE_URL)).hostname } catch { dbHost = "" }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(dbHost)) throw new Error("seed-demo refuses to run: DATABASE_URL must be a database on this machine (localhost)")
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const tenants: any = container.resolve(TENANT_MODULE)
  const secrets: Record<string, any> = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {}
  // Persist after every generated secret so a crash never loses a credential.
  const save = () => fs.writeFileSync(OUT, JSON.stringify(secrets, null, 2), { mode: 0o600 })

  await ensurePlatformBase(container)

  const adminEmail = process.env.FOULAD_ADMIN_EMAIL || "platform-admin@foulad-os.local"
  const admin = await ensureUser(container, adminEmail, process.env.FOULAD_ADMIN_PASSWORD, "Platform Admin")
  if (admin.password) { secrets.platform_admin = { email: adminEmail, password: admin.password }; save() }
  if (!(await tenants.listPlatformAdmins({ user_id: admin.user.id })).length) await tenants.createPlatformAdmins({ user_id: admin.user.id })

  const provisioned: Record<string, any> = secrets.tenants ?? {}
  for (const spec of DEMO_TENANTS) {
    const r = await provisionTenant(container, spec)
    if (r.created) provisioned[spec.handle] = { tenant_id: r.tenant.id, publishable_key: r.publishable_key, region_id: r.region_id }
    else {
      provisioned[spec.handle] ??= { tenant_id: r.tenant.id }
      // Recover the publishable key token (publishable keys are public by design).
      if (!provisioned[spec.handle].publishable_key) {
        // Look up via the link table + API key module (Query graph on Foulad entities is not used anywhere).
        const keyIds = await TenantScope.publishableKeyIds(container, r.tenant.id)
        const [key] = keyIds.length ? await (container.resolve(Modules.API_KEY) as any).listApiKeys({ id: keyIds }, { take: 1 }) : []
        provisioned[spec.handle].publishable_key = key?.token
      }
    }
  }
  secrets.tenants = provisioned
  save()

  const actor = await actorFromUser(container, admin.user.id)
  const call = async (capability: string, tenant: string, input: any, key: string) => {
    const r = await invoke(container, actor, { capability, tenant, input, idempotency_key: `seed:${key}` }, { channel: "admin" })
    if (!r.ok) throw new Error(`${capability} ${key}: ${JSON.stringify(r.error)}`)
    return r.data as any
  }

  for (const spec of DEMO_TENANTS) {
    const catIds: Record<string, string> = {}
    const existingCats = await call("catalog.categories.list", spec.handle, {}, "noop").catch(() => [])
    for (const c of spec.categories) {
      const found = (existingCats as any[]).find((e) => e.handle === `${spec.handle}-${c.key}`)
      catIds[c.key] = found?.id ?? (await call("catalog.categories.create", spec.handle, { name: c.name, name_ar: c.name_ar, handle: c.key }, `${spec.handle}:cat:${c.key}`)).id
    }
    for (const p of spec.products) {
      await call("catalog.products.create", spec.handle, {
        title: p.title, title_ar: p.title_ar, handle: `${spec.handle}-${p.handle}`, description: p.description, description_ar: p.description_ar,
        status: "published", thumbnail: `${MEDIA}/demo/${spec.handle}/${p.handle}.svg`, category_ids: [catIds[p.cat]],
        variants: [{ title: "Default", sku: `${spec.handle.toUpperCase().slice(0, 3)}-${p.handle.toUpperCase()}`.slice(0, 64), price: p.price, initial_stock: p.stock }],
      }, `${spec.handle}:product:${p.handle}`)
    }
    if (spec.promo) await call("promotions.create", spec.handle, { ...spec.promo, activate: true }, `${spec.handle}:promo:${spec.promo.code}`)
  }

  // Demo vending machine for the QA shop, stocked by a physical count.
  const devices: any = container.resolve(DEVICE_MODULE)
  const fsTenant = provisioned["qa-shop"].tenant_id
  let [atm] = await devices.listDevices({ code: "QATM-001" })
  if (!atm) {
    const r = await registerDevice(container, fsTenant, { code: "QATM-001", name: "QA vending machine (test)", city: "Manama" })
    atm = r.device
    secrets.devices = { ...(secrets.devices ?? {}), "QATM-001": r.token }
    save()
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "variant", fields: ["id", "sku"], filters: { sku: ["QA--GAN-CHARGER-65W", "QA--USB-C-CABLE-2M", "QA--SMART-PLUG"] } })
    await reconcileStock(container, atm, data.map((v: any) => ({ variant_id: v.id, quantity: 8 })))
  }

  // API clients (BYOA) used for MCP demos and isolation tests. Secrets are shown once (file only).
  const ensureClient = async (key: string, name: string, scopes: string[], grants: [string, string][]) => {
    const [existing] = await tenants.listApiClients({ name })
    if (existing) return
    const s = generateSecret("ai")
    const client = await tenants.createApiClients({ name, kind: "ai_assistant", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes }, created_by: admin.user.id, expires_at: new Date(Date.now() + 90 * 864e5) })
    await tenants.createTenantMembers(grants.map(([h, role]) => ({ tenant_id: provisioned[h].tenant_id, actor_type: "api_client", actor_id: client.id, role })))
    secrets.api_clients = { ...(secrets.api_clients ?? {}), [key]: { id: client.id, name, token: s.token } }
    save()
  }
  // QA credentials are seated on the permanent QA businesses only (qa-shop, qa-market, qa-sedra-app-1): Core refuses
  // any other seat for a QA credential (qa-scope.ts). The QA marketplace is created below, so the operator's viewer
  // seat there is added after it exists.
  await ensureClient("operator", "QA operator (QA Shop + QA Marketplace viewer)", GRANTABLE_SCOPES.filter((s) => s !== "payments:sensitive"), [["qa-shop", "manager"]])
  // Read-only key for the isolation partner (qa-sedra-app-1, a permanent QA business) used by the acceptance suite.
  await ensureClient("isolation_readonly", "QA read-only assistant (isolation partner)", READ_ONLY_SCOPES, [["qa-sedra-app-1", "viewer"]])
  await ensureClient("finance", "Finance assistant (refund proposals)", [...READ_ONLY_SCOPES, "payments:sensitive"], [["qa-shop", "manager"], ["qa-sedra-app-1", "manager"]])

  // No test account is seated on a business outside the permanent QA list: the former "Midad owner" test account
  // (owner of midad-store, and of arab-backup on the suites' side) is gone. Admin isolation is checked with the
  // dedicated QA owner of qa-sedra-app-1 below.
  // The acceptance suite's isolation partner is qa-sedra-app-1 (a permanent QA business). Its owner is a dedicated QA
  // identity, never a real business's owner: a person who owns a real business is never seated on a QA business.
  const isolationPartner = provisioned["qa-sedra-app-1"]?.tenant_id
  const partnerEmail = "owner@qa-sedra-app-1.example.com"
  const partnerOwner = await ensureUser(container, partnerEmail, process.env.FOULAD_DEMO_MERCHANT_PASSWORD, "QA Partner Owner")
  if (partnerOwner.password) { secrets.isolation_owner = { email: partnerEmail, password: partnerOwner.password }; save() }
  if (isolationPartner && !(await tenants.listTenantMembers({ tenant_id: isolationPartner, actor_type: "user", actor_id: partnerOwner.user.id })).length) {
    await tenants.createTenantMembers({ tenant_id: isolationPartner, actor_type: "user", actor_id: partnerOwner.user.id, role: "owner" })
  }

  // Option (b): marketplaces with vendors. Vendor products are created BY the vendor accounts (exercises vendor scoping).
  // The Sedra Marketplace keeps its sample vendors for local development; the suites use the QA marketplace.
  const mk: any = container.resolve(MARKETPLACE_MODULE)
  for (const MK of [DEMO_MARKETPLACE, QA_MARKETPLACE]) {
    const m = await provisionTenant(container, MK)
    if (m.created) {
      await tenants.updateTenants({ id: m.tenant.id, mode: "marketplace", settings: { ...(m.tenant.settings ?? {}), accepting_vendors: true } })
      await syncMarketplaceModule(container, m.tenant.id, "marketplace")
      provisioned[MK.handle] = { tenant_id: m.tenant.id, publishable_key: (m as any).publishable_key, region_id: (m as any).region_id }
    } else if (!provisioned[MK.handle]?.publishable_key) {
      const keyIds = await TenantScope.publishableKeyIds(container, m.tenant.id)
      const [key] = keyIds.length ? await (container.resolve(Modules.API_KEY) as any).listApiKeys({ id: keyIds }, { take: 1 }) : []
      provisioned[MK.handle] = { tenant_id: m.tenant.id, publishable_key: key?.token }
    }
    secrets.tenants = provisioned
    save()
    const mid = provisioned[MK.handle].tenant_id
    secrets.vendors = secrets.vendors ?? {}
    for (const v of MK.vendors) {
      let [vendor] = await mk.listVendors({ tenant_id: mid, handle: v.handle })
      if (!vendor) vendor = await mk.createVendors({ tenant_id: mid, handle: v.handle, name: v.name, name_ar: v.name_ar, commission_rate: v.commission_rate })
      const owner = await ensureUser(container, v.owner_email, process.env.FOULAD_DEMO_MERCHANT_PASSWORD, `${v.name} Owner`)
      if (!(await tenants.listTenantMembers({ tenant_id: mid, actor_type: "user", actor_id: owner.user.id })).length) {
        await tenants.createTenantMembers({ tenant_id: mid, actor_type: "user", actor_id: owner.user.id, role: "owner", vendor_id: vendor.id })
      }
      secrets.vendors[v.handle] = { vendor_id: vendor.id, owner_email: v.owner_email, user_id: owner.user.id }
      save()
      const vendorActor = await actorFromUser(container, owner.user.id)
      for (const p of v.products) {
        const r = await invoke(container, vendorActor, { capability: "catalog.products.create", tenant: mid, idempotency_key: `seed:${v.handle}:${p.handle}`, input: {
          title: p.title, title_ar: p.title_ar, handle: `${MK.handle}-${p.handle}`, description: p.description, status: "published",
          ...(MK === DEMO_MARKETPLACE ? { thumbnail: `${MEDIA}/demo/${MK.handle}/${p.handle}.svg` } : {}), variants: [{ title: "Default", sku: `MKT-${p.handle.toUpperCase()}`.slice(0, 64), price: p.price, initial_stock: p.stock }],
        } }, { channel: "admin" })
        if (!r.ok) throw new Error(`vendor product ${p.handle}: ${JSON.stringify(r.error)}`)
      }
    }
  }

  // The operator's second seat: viewer on the QA marketplace (insufficient-role checks), never on a real business.
  {
    const [op] = await tenants.listApiClients({ name: "QA operator (QA Shop + QA Marketplace viewer)" })
    const mkt = provisioned[QA_MARKETPLACE.handle]?.tenant_id
    if (op && mkt && !(await tenants.listTenantMembers({ tenant_id: mkt, actor_type: "api_client", actor_id: op.id })).length) {
      await tenants.createTenantMembers({ tenant_id: mkt, actor_type: "api_client", actor_id: op.id, role: "viewer" })
    }
  }

  // Test businesses are flagged so reports, dashboards and public surfaces leave them out.
  for (const h of TEST_BUSINESS_HANDLES) {
    const [t] = await tenants.listTenants({ handle: h })
    if (t && t.settings?.test_business !== true) await tenants.updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: true } })
  }

  fs.writeFileSync(OUT, JSON.stringify(secrets, null, 2), { mode: 0o600 })
  logger.info(`[foulad] demo seed complete: ${DEMO_TENANTS.length} tenants. Secrets written to ${OUT} (keep private, never commit).`)
}
