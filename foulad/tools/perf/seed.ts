/**
 * Sedra performance-benchmark dataset (local databases only).
 *
 *   cd foulad/apps/backend
 *   NODE_ENV=development NODE_PATH=$PWD/node_modules npx medusa exec ../../tools/perf/seed.ts
 *
 * Run it after seed-demo.ts and ci-platform-admin-session.ts (bench.mjs does all three). It adds, on top of the demo
 * businesses:
 *   - extra businesses up to PERF_BUSINESSES (default 50) in BHD / USD / SAR, some flagged as test businesses;
 *   - PERF_PRODUCTS extra catalog products in midad-store and foulad-market (storefront listing pages of 24);
 *   - PERF_ORDERS orders (default 20000) spread over PERF_DAYS (default 60) days: 1-4 lines, VAT tax lines
 *     (10% BHD, 15% SAR, none USD), shipping, 3-decimal amounts, captures, partial and full refunds, cancellations,
 *     unpaid orders; marketplace orders get vendor shares with commission;
 *   - Sedra billing accounts, monthly invoices and ledger entries (live and sandbox), and audit log rows (last 48 h).
 *
 * Refuses to run on Railway, in a production runtime, or against a database that is not on this machine.
 * Idempotent per dataset: re-running adds nothing when PERF_ORDERS orders tagged metadata.perf already exist.
 */
import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import "../../apps/backend/src/lib/foulad/capabilities"
import { provisionTenant } from "../../apps/backend/src/lib/foulad/provision"
import { invoke } from "../../apps/backend/src/lib/foulad/pipeline"
import { actorFromUser } from "../../apps/backend/src/lib/foulad/actor"
import { TENANT_MODULE } from "../../apps/backend/src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../apps/backend/src/modules/marketplace"
import { BILLING_MODULE } from "../../apps/backend/src/modules/billing"
import { AGENT_GOVERNANCE_MODULE } from "../../apps/backend/src/modules/agent-governance"

/** Dataset sizes from the environment: whole numbers in a sane range only (DAYS is used in SQL). */
const N = (k: string, d: number, max = 1_000_000) => {
  const n = process.env[k] ? Number(process.env[k]) : d
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${k} must be a whole number between 0 and ${max}`)
  return n
}
const BUSINESSES = N("PERF_BUSINESSES", 50)
const ORDERS = N("PERF_ORDERS", 20000)
const DAYS = Math.max(1, N("PERF_DAYS", 60, 1830))
const PRODUCTS = N("PERF_PRODUCTS", 30)
const AUDIT = N("PERF_AUDIT_ROWS", 20000)
const CURRENCIES = ["bhd", "usd", "sar"] as const
const VAT: Record<string, number> = { bhd: 10, sar: 15, usd: 0 }

/** Deterministic PRNG so every run seeds the same dataset. */
let seed = 20261130
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]
const money = (cur: string, min: number, max: number) => Number((min + rnd() * (max - min)).toFixed(cur === "usd" ? 2 : cur === "bhd" ? 3 : 2))

function refusal() {
  const railway = Object.keys(process.env).filter((k) => k.startsWith("RAILWAY_"))
  if (railway.length) return "RAILWAY_* variables are present"
  if (!["development", "test"].includes(String(process.env.NODE_ENV))) return "NODE_ENV must be development or test"
  let host = ""
  try { host = new URL(String(process.env.DATABASE_URL)).hostname } catch { return "DATABASE_URL is not a URL" }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return "DATABASE_URL is not a database on this machine"
  const db = new URL(String(process.env.DATABASE_URL)).pathname.slice(1)
  if (!/^(pb1_|perf_)/.test(db) && process.env.PERF_ALLOW_ANY_DB !== "1") return `database ${db} does not start with perf_ or pb1_ (set PERF_ALLOW_ANY_DB=1 to override)`
  return null
}

export default async function perfSeed({ container }: ExecArgs) {
  const why = refusal()
  if (why) throw new Error(`Refusing to seed the benchmark dataset: ${why}`)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const tenants: any = container.resolve(TENANT_MODULE)
  const t0 = Date.now()

  const { rows: [{ n: already }] } = await pg.raw(`select count(*)::int as n from "order" where metadata->>'perf' = '1'`)
  if (already >= ORDERS) { logger.info(`[perf] dataset already present (${already} orders)`); return }

  // ---------------------------------------------------------------- businesses
  const existing = await tenants.listTenants({}, { take: 5000 })
  for (let i = existing.length + 1, k = 1; i <= BUSINESSES; i++, k++) {
    const cur = CURRENCIES[k % 3]
    const handle = `perf-biz-${String(k).padStart(2, "0")}`
    const r = await provisionTenant(container, { handle, name: `Perf Business ${k}`, currency_code: cur, timezone: cur === "sar" ? "Asia/Riyadh" : "Asia/Bahrain" })
    if (k % 11 === 0) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
  }
  const all = await tenants.listTenants({}, { take: 5000 })
  const { rows: links } = await pg.raw(`select foulad_tenant_id as tenant_id, sales_channel_id from foulad_tenant_foulad_tenant_sales_channel_sales_channel where deleted_at is null`)
  const scOf = new Map<string, string>(links.map((l: any) => [l.tenant_id, l.sales_channel_id]))
  logger.info(`[perf] ${all.length} businesses (${all.filter((t: any) => /^qa-/.test(t.handle) || t.settings?.test_business).length} test)`)

  // ---------------------------------------------------------------- catalog (through the governed pipeline, like the demo seed)
  const users: any = container.resolve(Modules.USER)
  const [admin] = await users.listUsers({ email: process.env.FOULAD_ADMIN_EMAIL || "platform-admin@foulad-os.local" })
  if (admin && PRODUCTS > 0) {
    const actor = await actorFromUser(container, admin.id)
    for (const h of ["midad-store", "foulad-market"]) {
      const t = all.find((x: any) => x.handle === h)
      if (!t) continue
      const cats: any = await invoke(container, actor, { capability: "catalog.categories.list", tenant: h, input: {}, idempotency_key: `perf:${h}:cats` }, { channel: "admin" })
      const catIds = (cats.ok ? cats.data : []).map((c: any) => c.id)
      for (let p = 1; p <= PRODUCTS; p++) {
        const r = await invoke(container, actor, {
          capability: "catalog.products.create", tenant: h, idempotency_key: `perf:${h}:p${p}`,
          input: {
            title: `Perf product ${p}`, title_ar: `منتج ${p}`, handle: `${h}-perf-${p}`, description: "Benchmark catalog item with a realistic description length. ".repeat(3),
            status: "published", ...(catIds.length ? { category_ids: [catIds[p % catIds.length]] } : {}),
            variants: [{ title: "Default", sku: `PERF-${h.slice(0, 3).toUpperCase()}-${p}`, price: money("bhd", 1, 40), initial_stock: 50 }],
          },
        }, { channel: "admin" })
        if (!r.ok && (r as any).error?.code !== "conflict") logger.warn(`[perf] product ${h}/${p}: ${JSON.stringify((r as any).error).slice(0, 200)}`)
      }
    }
  }

  // ---------------------------------------------------------------- orders
  const orderSvc: any = container.resolve(Modules.ORDER)
  const mk: any = container.resolve(MARKETPLACE_MODULE)
  const vendors = await mk.listVendors({}, { take: 1000 })
  // Order volume is skewed: a few busy businesses, a long tail.
  const weights = all.map((t: any, i: number) => ({ t, w: i < 6 ? 8 : 1 }))
  const totalW = weights.reduce((s: number, x: any) => s + x.w, 0)
  const pickTenant = () => { let r = rnd() * totalW; for (const x of weights) { if ((r -= x.w) <= 0) return x.t } return weights[0].t }
  const BATCH = 100
  let made = already
  const counts = { refunded_full: 0, refunded_partial: 0, canceled: 0, unpaid: 0, vendor_shares: 0 }
  while (made < ORDERS) {
    const batch: any[] = []
    const meta: any[] = []
    for (let i = 0; i < Math.min(BATCH, ORDERS - made); i++) {
      const t = pickTenant()
      const cur = t.default_currency_code || "bhd"
      const rate = VAT[cur] ?? 0
      const lines = 1 + Math.floor(rnd() * 4)
      const items = Array.from({ length: lines }, (_, j) => ({
        title: `Item ${j + 1}`, quantity: 1 + Math.floor(rnd() * 3), unit_price: money(cur, 0.5, 60),
        tax_lines: rate ? [{ code: "VAT", rate, description: `VAT ${rate}%` }] : [],
      }))
      const ship = money(cur, 0, 3)
      const net = items.reduce((s, it) => s + it.unit_price * it.quantity, 0) + ship
      // Exact order total (prices have at most 3 decimals and VAT is a whole percent), so captures equal the total.
      const total = Number((net * (1 + rate / 100)).toFixed(5))
      const r = rnd()
      const status = r < 0.05 ? "canceled" : r < 0.6 ? "completed" : "pending"
      const tx: any[] = []
      const u = rnd()
      if (status !== "canceled" && u > 0.1) {
        tx.push({ amount: total, currency_code: cur, reference: "capture", reference_id: `perf_cap_${made + i}` })
        if (u > 0.97) { tx.push({ amount: -total, currency_code: cur, reference: "refund", reference_id: `perf_ref_${made + i}` }); counts.refunded_full++ }
        else if (u > 0.92) { tx.push({ amount: -Number((total * 0.3).toFixed(3)), currency_code: cur, reference: "refund", reference_id: `perf_ref_${made + i}` }); counts.refunded_partial++ }
      } else if (status === "canceled") counts.canceled++
      else counts.unpaid++
      batch.push({
        sales_channel_id: scOf.get(t.id), currency_code: cur, email: `shopper${Math.floor(rnd() * 5000)}@perf.example.com`, status,
        items, shipping_methods: [{ name: "Standard delivery", amount: ship, tax_lines: rate ? [{ code: "VAT", rate, description: `VAT ${rate}%` }] : [] }],
        shipping_address: { first_name: "Perf", last_name: "Shopper", address_1: "Road 1", city: cur === "sar" ? "Riyadh" : "Manama", country_code: cur === "sar" ? "sa" : "bh" },
        transactions: tx, metadata: { perf: "1" },
      })
      meta.push({ t, cur, items })
    }
    const created = await orderSvc.createOrders(batch)
    // Marketplace orders: one vendor share per order (vendor of that marketplace).
    const shares: any[] = []
    created.forEach((o: any, i: number) => {
      const { t, cur, items } = meta[i]
      if (t.mode !== "marketplace") return
      const vs = vendors.filter((v: any) => v.tenant_id === t.id)
      if (!vs.length) return
      const v = pick(vs)
      const subtotal = Number(items.reduce((s: number, it: any) => s + it.unit_price * it.quantity, 0).toFixed(3))
      const rate = Number(v.commission_rate ?? 10)
      const commission = Number((subtotal * rate / 100).toFixed(3))
      shares.push({
        tenant_id: t.id, vendor_id: v.id, order_id: o.id, item_ids: (o.items ?? []).map((x: any) => x.id), currency_code: cur,
        subtotal, commission, payout: Number((subtotal - commission).toFixed(3)), commission_rate: rate, commission_basis: "vendor_line_subtotal",
        status: o.status === "canceled" ? "canceled" : rnd() < 0.5 ? "fulfilled" : "open",
      })
    })
    if (shares.length) { await mk.createVendorOrders(shares); counts.vendor_shares += shares.length }
    made += created.length
    if (made % 2000 < BATCH) logger.info(`[perf] orders ${made}/${ORDERS} (${Math.round((Date.now() - t0) / 1000)} s)`)
  }
  // Spread orders (and their vendor shares) over the period; most recent days are busier.
  await pg.raw(`update "order" set created_at = now() - (power(random(), 1.3) * make_interval(days => ?)) where metadata->>'perf' = '1'`, [DAYS])
  await pg.raw(`update foulad_vendor_order v set created_at = o.created_at from "order" o where o.id = v.order_id and o.metadata->>'perf' = '1'`)

  // ---------------------------------------------------------------- Sedra billing (platform ledger)
  const billing: any = container.resolve(BILLING_MODULE)
  const accounts = await billing.listBillingAccounts({}, { take: 5000 })
  const have = new Set(accounts.map((a: any) => a.tenant_id))
  const now = new Date()
  const newAccounts = all.filter((t: any) => !have.has(t.id)).map((t: any, i: number) => ({
    tenant_id: t.id, plan_code: pick(["starter", "growth", "pro"]), cycle: i % 5 === 0 ? "yearly" : "monthly", currency_code: t.default_currency_code || "bhd",
    status: pick(["active", "active", "active", "trialing", "past_due", "cancelled", "complimentary"]), mode: i % 3 === 0 ? "sandbox" : "live",
    activated_at: new Date(now.getTime() - (30 + rnd() * 300) * 864e5), current_period_start: new Date(now.getTime() - 10 * 864e5), current_period_end: new Date(now.getTime() + 20 * 864e5),
  }))
  const createdAccounts = newAccounts.length ? await billing.createBillingAccounts(newAccounts) : []
  const invoices: any[] = []
  for (const a of createdAccounts) {
    for (let m = 0; m < 6; m++) {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m, 1)), end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m + 1, 1))
      const sub = money(a.currency_code, 9, 49), tax = Number((sub * (VAT[a.currency_code] ?? 0) / 100).toFixed(3))
      const paid = m > 0 || rnd() < 0.5
      invoices.push({
        tenant_id: a.tenant_id, account_id: a.id, number: `PERF-${a.tenant_id.slice(-6)}-${m}`, period: start.toISOString().slice(0, 7), status: paid ? "paid" : "open", mode: a.mode,
        currency_code: a.currency_code, lines: [{ description: "Sedra subscription", service_start: start.toISOString(), service_end: end.toISOString(), amount: String(sub) }],
        subtotal: String(sub), tax: String(tax), total: String(Number((sub + tax).toFixed(3))), issued_at: start, due_at: new Date(+start + 14 * 864e5), paid_at: paid ? new Date(+start + 3 * 864e5) : null,
      })
    }
  }
  const createdInvoices = invoices.length ? await billing.createBillingInvoices(invoices) : []
  const ledger = createdInvoices.filter((i: any) => i.status === "paid").map((i: any) => ({
    tenant_id: i.tenant_id, invoice_id: i.id, kind: "invoice_paid", mode: i.mode, currency_code: i.currency_code, amount: i.total, occurred_at: i.paid_at,
  }))
  ledger.push(...ledger.filter(() => rnd() < 0.05).map((l: any) => ({ ...l, kind: "refund", amount: String(Number((Number(l.amount) / 2).toFixed(3))) })))
  if (ledger.length) await billing.createBillingLedgerEntries(ledger)

  // ---------------------------------------------------------------- audit log (admin overview: last 24 h operations)
  const gov: any = container.resolve(AGENT_GOVERNANCE_MODULE)
  for (let i = 0; i < AUDIT; i += 1000) {
    await gov.createAuditLogs(Array.from({ length: Math.min(1000, AUDIT - i) }, () => ({
      actor_type: pick(["user", "api_client", "device"]), actor_id: `perf_actor_${Math.floor(rnd() * 200)}`, tenant_id: pick(all as any[]).id,
      capability: pick(["catalog.products.list", "orders.list", "catalog.products.update", "inventory.adjust", "reports.sales"]), action_class: pick(["read", "read", "write"]),
      status: pick(["success", "success", "success", "success", "denied", "failed"]), channel: pick(["mcp", "app", "admin", "api", "app.qa"]), duration_ms: Math.floor(rnd() * 400),
    })))
  }
  await pg.raw(`update foulad_audit_log set created_at = now() - random() * interval '48 hours' where actor_id like 'perf_actor_%'`)
  await pg.raw(`analyze`)

  logger.info(`[perf] seed complete in ${Math.round((Date.now() - t0) / 1000)} s: ${made} orders ${JSON.stringify(counts)}, ${createdAccounts.length} billing accounts, ${createdInvoices.length} invoices, ${ledger.length} ledger rows, ${AUDIT} audit rows`)
}
