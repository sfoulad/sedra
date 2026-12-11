import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { TENANT_MODULE } from "../modules/tenant"
import { TenantScope } from "../lib/foulad/scope"
import { isTestBusiness } from "../lib/foulad/test-business"
import { isTestEmail } from "../lib/foulad/test-accounts"
import { markTestIdentity } from "../lib/foulad/production-metrics"
import { PROVEN_EMAIL_KEY } from "../lib/foulad/identity-policy"
import { insertMigrationAudit, type AuditInserter } from "../lib/foulad/migration-audit"
import { getCapability } from "../lib/foulad/capabilities"
import { emitProductMaster } from "../lib/foulad/erp/master"

/**
 * Synthetic accounting fixtures for the owner-approved pooled-accounting validation (2026-12-11), in `qa-pool-a` ONLY:
 *
 * 1. one published product with one variant priced BHD 300.000, created by the same capability handler a real merchant's
 *    catalogue uses (`catalog.products.create`), then handed to the ERP master-data emitter exactly as the `product.upserted`
 *    subscriber does (the outbox row is created by the existing emitter, never by this script);
 * 2. one restricted QA identity: a reserved test email, role `manager` (the lowest role that can read the ERP finance reports:
 *    `finance.erp_report` and the invoice reads need manager; catalogue and orders need operator), seated in qa-pool-a only.
 *    No password or secret is stored. Sign-in is the existing developer sign-in (`/auth/dev`), whose secret Guardian holds
 *    (the QA secret in production); that session is never a platform administrator and sees test businesses only.
 *
 * `qa-pool-b` is never touched: it stays the isolation counterpart (no variant, no identity). The script refuses a handle that is
 * not a test business, an identity that is a platform administrator or seated elsewhere, and never grants a platform role.
 * Opening stock is 0 on purpose (the capability seeds stock in a separate workflow, not in the product transaction): the QA
 * identity sets stock afterwards with `inventory.levels.set`.
 *
 * Idempotent: a second run changes nothing. Off unless SEDRA_QA_POOL_FIXTURES=1. Logs handles, ids and outcomes only. Never
 * fails a deploy. Re-run on demand with `npx medusa exec ./src/scripts/qa-pool-fixtures.ts`.
 */
export const FIXTURES_FLAG = "SEDRA_QA_POOL_FIXTURES"

export const FIXTURE = {
  handle: "qa-pool-a",
  product_handle: "qa-pool-a-300",
  sku: "QA-POOL-A-300",
  title: "QA pool A fixture 300.000 BHD (synthetic)",
  title_ar: "منتج اختبار تجريبي للمجمع أ بسعر 300.000 دينار (تجريبي)",
  variant_title: "Fixture 300.000 BHD (synthetic)",
  price: 300,
  currency: "bhd",
  initial_stock: 0,
  identity_email: "apple.qa-pool-a@fixtures.example.test",
  identity_role: "manager",
} as const

const ACTOR_ID = "migration:qa-pool-validation-fixtures"

export type FixtureDeps = {
  /** Creates the product through the catalogue capability; returns its id. Replaceable in tests. */
  createProduct?: (c: any, tenantId: string) => Promise<{ id: string }>
  createUser?: (c: any, email: string) => Promise<{ id: string }>
  emit?: (c: any, productId: string, env: NodeJS.ProcessEnv) => Promise<Array<{ status: string; reason?: string }>>
  readPrice?: (c: any, productId: string) => Promise<Array<{ sku: string | null; amounts: Array<{ currency_code: string; amount: number }> }>>
  insertAudit?: AuditInserter
}

async function defaultCreateProduct(c: any, tenantId: string) {
  const cap: any = getCapability("catalog.products.create")
  if (!cap) throw new Error("catalog_capability_missing")
  const input = cap.input.parse({
    title: FIXTURE.title, title_ar: FIXTURE.title_ar, handle: FIXTURE.product_handle, status: "published",
    description: "Synthetic fixture for pooled accounting validation. Not for sale.", description_ar: "منتج تجريبي للتحقق من المحاسبة. ليس للبيع.",
    variants: [{ title: FIXTURE.variant_title, sku: FIXTURE.sku, price: FIXTURE.price, initial_stock: FIXTURE.initial_stock }],
  })
  const ctx = { container: c, tenantId, vendorId: null, actor: { type: "system", id: ACTOR_ID, scopes: "*", platformAdmin: false, memberships: {} }, channel: "workflow", requestId: "qa-pool-fixtures", idempotencyKey: "qa-pool-a-300" }
  return (await cap.handler(ctx, input)) as { id: string }
}

async function defaultCreateUser(c: any, email: string) {
  const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email, first_name: "QA pool A", last_name: "Apple (synthetic)", metadata: { [PROVEN_EMAIL_KEY]: email } }] } as any })
  return result[0]
}

async function defaultReadPrice(c: any, productId: string) {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["id", "variants.sku", "variants.prices.amount", "variants.prices.currency_code"], filters: { id: productId } })
  return (data[0]?.variants ?? []).map((v: any) => ({ sku: v.sku ?? null, amounts: (v.prices ?? []).map((p: any) => ({ currency_code: p.currency_code, amount: Number(p.amount) })) }))
}

type ProductOutcome = { outcome: "created" | "exists" | "refused"; reason?: string; product_id?: string; price_ok?: boolean }

async function ensureProduct(c: any, tenant: any, deps: FixtureDeps): Promise<ProductOutcome> {
  const [found] = await c.resolve(Modules.PRODUCT).listProducts({ handle: FIXTURE.product_handle }, { take: 1, withDeleted: true, select: ["id", "deleted_at"] })
  let id: string
  let outcome: "created" | "exists"
  if (found) {
    if (found.deleted_at) return { outcome: "refused", reason: "product_deleted" }
    if ((await TenantScope.tenantOfProduct(c, found.id)) !== tenant.id) return { outcome: "refused", reason: "handle_taken_elsewhere" }
    id = found.id
    outcome = "exists"
  } else {
    id = (await (deps.createProduct ?? defaultCreateProduct)(c, tenant.id)).id
    outcome = "created"
  }
  const rows = await (deps.readPrice ?? defaultReadPrice)(c, id)
  const price_ok = rows.length === 1 && rows[0].sku === FIXTURE.sku && rows[0].amounts.length === 1 && rows[0].amounts[0].currency_code === FIXTURE.currency && rows[0].amounts[0].amount === FIXTURE.price
  return { outcome, product_id: id, price_ok }
}

type IdentityOutcome = { outcome: "created" | "exists" | "refused"; reason?: string; user_id?: string; seat?: "seated" | "role_set" | "already_seated" }

async function ensureIdentity(c: any, tenant: any, env: NodeJS.ProcessEnv, deps: FixtureDeps): Promise<IdentityOutcome> {
  const email = FIXTURE.identity_email
  if (!isTestEmail(email)) return { outcome: "refused", reason: "not_reserved_test_email" }
  if (String(env.FOULAD_SUPERADMIN_EMAILS ?? "").toLowerCase().split(/[\s,;]+/).includes(email)) return { outcome: "refused", reason: "configured_super_admin" }
  const users = c.resolve(Modules.USER)
  const tenants = c.resolve(TENANT_MODULE)
  const matches = (await users.listUsers({ email }, { take: 2, select: ["id", "email"] })).filter((u: any) => String(u.email).toLowerCase() === email)
  if (matches.length > 1) return { outcome: "refused", reason: "ambiguous_user" }
  let user = matches[0]
  const existed = !!user
  if (user && (await tenants.listPlatformAdmins({ user_id: user.id })).length) return { outcome: "refused", reason: "platform_admin" }
  if (user) {
    const elsewhere = (await tenants.listTenantMembers({ actor_type: "user", actor_id: user.id }, { take: 50 })).filter((m: any) => m.tenant_id !== tenant.id)
    if (elsewhere.length) return { outcome: "refused", reason: "seated_in_other_business" }
  }
  if (!user) user = await (deps.createUser ?? defaultCreateUser)(c, email)
  await markTestIdentity(c, user.id)
  const [seat] = await tenants.listTenantMembers({ tenant_id: tenant.id, actor_type: "user", actor_id: user.id }, { take: 1 })
  const audit = async (what: string) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction((trx: any) => (deps.insertAudit ?? insertMigrationAudit)(trx, {
    actor_id: ACTOR_ID, tenant_id: tenant.id, capability: "admin.users.memberships", action_class: "sensitive", channel: "migration",
    input_redacted: { role: FIXTURE.identity_role, identity: "qa_pool_apple", change: what },
    result_summary: { tenant_id: tenant.id, handle: tenant.handle, user_id: user.id, platform_admin_changed: false },
  }))
  let result: IdentityOutcome["seat"] = "already_seated"
  if (!seat) { await tenants.createTenantMembers({ tenant_id: tenant.id, actor_type: "user", actor_id: user.id, role: FIXTURE.identity_role }); await audit("seated"); result = "seated" }
  else if (seat.role !== FIXTURE.identity_role) { await tenants.updateTenantMembers({ id: seat.id, role: FIXTURE.identity_role }); await audit("role_set"); result = "role_set" }
  return { outcome: existed ? "exists" : "created", user_id: user.id, seat: result }
}

export async function ensureFixtures(c: any, env: NodeJS.ProcessEnv = process.env, deps: FixtureDeps = {}) {
  const [tenant] = await c.resolve(TENANT_MODULE).listTenants({ handle: FIXTURE.handle }, { take: 1 })
  if (!tenant) return { handle: FIXTURE.handle, outcome: "absent" as const }
  if (!isTestBusiness(tenant)) return { handle: FIXTURE.handle, tenant_id: tenant.id, outcome: "refused_not_test_business" as const }
  if (String(tenant.default_currency_code ?? "").toLowerCase() !== FIXTURE.currency) return { handle: FIXTURE.handle, tenant_id: tenant.id, outcome: "refused_currency" as const }
  const product = await ensureProduct(c, tenant, deps)
  // Same path as the product.created/updated subscriber (a no-op row when it already exists); never fails the identity step.
  let erp: Array<{ status: string; reason?: string }> = []
  if (product.product_id) erp = await (deps.emit ?? ((cc, id, e) => emitProductMaster(cc, id, { env: e })))(c, product.product_id, env).catch(() => [{ status: "skipped", reason: "emit_error" }])
  const identity = await ensureIdentity(c, tenant, env, deps)
  return { handle: FIXTURE.handle, tenant_id: tenant.id, outcome: "ensured" as const, product, erp: erp.map((r) => (r.reason ? `${r.status}:${r.reason}` : r.status)), identity }
}

export default async function erpPoolValidationFixtures({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  if (process.env[FIXTURES_FLAG] !== "1") {
    log.info(`[sedra] erp pool validation fixtures skipped (${FIXTURES_FLAG} is not 1); run src/scripts/qa-pool-fixtures.ts with it set`)
    return
  }
  try {
    log.info(`[sedra] erp pool validation fixtures ${JSON.stringify(await ensureFixtures(container))}`)
  } catch (e: any) {
    log.warn(`[sedra] erp pool validation fixtures stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
