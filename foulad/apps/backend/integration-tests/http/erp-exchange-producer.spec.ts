import fs from "node:fs"
import path from "node:path"
import { execSync } from "node:child_process"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { INVENTORY_EMITTER_ENV, recordMovement } from "../../src/lib/foulad/erp/inventory-movement"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { HELD_NOT_DEPLOYED } from "../../src/lib/foulad/erp/inventory-wire"
import { RELEASE_ALLOWLIST_ENV } from "../../src/lib/foulad/erp/release-allowlist"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned, emitPayoutSettled, emitPaymentCaptured, emitPaymentRefunded, emitPaymentReversed, emitChargebackOpened, REFUND_SETTLE_MS } from "../../src/lib/foulad/erp/emit"
import { emitProductMaster } from "../../src/lib/foulad/erp/master"
import { registrationEventsOf } from "../../src/lib/foulad/erp/registration-event"
import { classifyResponse } from "../../src/lib/foulad/erp/client"
import { coreStateOf, parseExchange, parseResults, PRODUCED_FLOWS, exchangeSource, exchangeText, harnessProblems, typeCounts, type ExchangeRow } from "../../src/lib/foulad/erp/exchange-format"

jest.setTimeout(600 * 1000)

/**
 * The producer of the recorded-exchange bridge (sedra-erp docs/core-contracts/core-exchange-bridge.md): synthetic businesses only, Core's REAL
 * emitters and outbox on real Postgres, one business and one exchange file per flow. Each file holds the rows the real outbox delivers, in the
 * order `claimDue` sends them, captured at the delivery seam (`deliverDue` with a recording sender), so the envelope is exactly what the gateway
 * would be given (the actor and correlation id after wireActor / wireCorrelation) and `payload` is the STORED immutable body, never rebuilt.
 *
 * Flags: the emitter flags a flow needs (standalone refund, inventory emitter, held-release allowlist) are set only on the env object this
 * spec passes to the real code; nothing is changed in code or configuration and process.env is not touched.
 *
 * Output: with SEDRA_WRITE_EXCHANGE=1 the files are written to foulad/qa/erp-exchange/ (SEDRA_EXCHANGE_OUT overrides the directory); without it the
 * spec only asserts. Dates are pinned to mid-day (09:00 UTC, 12:00 in Bahrain) so the UTC shift of Core #384 cannot move a movement to another day.
 * Rows that Core keeps but never delivers (held, skipped, dead-lettered) are not in the files; they are listed in the README from the log of this run.
 */
const OUT = process.env.SEDRA_EXCHANGE_OUT ?? (process.env.SEDRA_WRITE_EXCHANGE === "1" ? path.resolve(__dirname, "..", "..", "..", "..", "qa", "erp-exchange") : null)
const SHA = process.env.SEDRA_EXCHANGE_SHA ?? (() => { try { return execSync("git rev-parse --short=10 HEAD", { cwd: __dirname }).toString().trim() } catch { return "unknown" } })()
const KEPT: Record<string, { status: string; reason: string | null; type: string; event_id: string }[]> = {}

const D = "2026-12-20"
const at = (hhmm: string, day = D) => `${day}T${hhmm}:00Z`
const money = (v: number) => JSON.stringify({ value: String(v), precision: 20 })

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP exchange producer (Core real emitters and outbox, synthetic businesses)", () => {
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      // erp_sync is on by default; the emitter flags below are on THIS env object only.
      const BASE = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const ON = { ...BASE, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
      const INV = { ...BASE, [INVENTORY_EMITTER_ENV]: "1", [RELEASE_ALLOWLIST_ENV]: `${HELD_NOT_DEPLOYED}:inventory.adjusted|inventory.counted|inventory.written_off|inventory.reversed` } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const STAFF = "user:user_qa_staff"
      let seq = 0

      /** A fresh synthetic business with a ledger that started before every fact of the flow, its ERP site ready, and its VAT registration on record. */
      async function world(flow: string, opts: { vat?: boolean } = {}) {
        const handle = `qa-xchg-${flow}`.slice(0, 40)
        const r: any = await provisionTenant(c(), { handle, name: `QA exchange ${flow}`, settings: { test_business: true, vat: opts.vat === false ? { registered: false } : { registered: true, number: "990000000001", effective_from: "2026-01-01" } } })
        const tenantId = r.tenant.id as string
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(at("00:00", "2026-12-01")) })
        await setErpProvisioningState(c(), tenantId, "ready")
        return { tenant: r, tenantId, flow }
      }
      type World = Awaited<ReturnType<typeof world>>

      /** The tax registration record the ERP needs before any dated tax posting (the real builder and the real enqueue). */
      async function registration(w: World) {
        const builds = registrationEventsOf(w.tenantId, [{ jurisdiction: "BH", registered: true, number: "990000000001", effective_from: "2026-01-01", effective_to: null }])
        for (const b of builds) {
          if (!b.ok) throw new Error(`registration: ${b.reason}`)
          await enqueueErpEvent(c(), { tenantId: w.tenantId, type: "tax.registration_upserted", eventId: b.event.event_id, sourceId: b.event.registration_id, event: b.event as any, actor: SYSTEM }, BASE)
        }
      }

      async function product(w: World, sku: string, title: string, price: number) {
        const productSvc: any = c().resolve(Modules.PRODUCT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [p] = await productSvc.createProducts([{ title, status: "published", variants: [{ title: "Default variant", sku, manage_inventory: false, prices: [{ currency_code: "bhd", amount: price }] }] }])
        await link.create({ [TENANT_MODULE]: { foulad_tenant_id: w.tenantId }, [Modules.PRODUCT]: { product_id: p.id } })
        return { product_id: p.id as string, variant_id: p.variants[0].id as string, sku, price }
      }

      /** Bahrain standard VAT as the order carries it (net unit prices, 10 percent). */
      const VAT = [{ code: "BH-VAT", description: "VAT", rate: 10 }]
      /** What the order's customer owes, from Medusa's own totals (BHD, three decimals). */
      async function totalOf(orderId: string) {
        const { data: [o] } = await (c().resolve(ContainerRegistrationKeys.QUERY) as any).graph({ entity: "order", fields: ["id", "total"], filters: { id: orderId } })
        return Number(Number(o.total?.numeric ?? o.total).toFixed(3))
      }

      /** A real Medusa order of the business, dated mid-day, with a synthetic customer (reserved example.com mailbox, never in the file). */
      async function order(w: World, lines: { p: Awaited<ReturnType<typeof product>>; qty: number }[], opts: { shipping?: number; email?: string; day?: string } = {}) {
        const { result } = await createOrderWorkflow(c()).run({
          input: {
            region_id: w.tenant.region_id, sales_channel_id: w.tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: opts.email ?? "synthetic.shopper@example.com",
            items: lines.map((l) => ({ title: l.p.sku, quantity: l.qty, unit_price: l.p.price, variant_id: l.p.variant_id, product_id: l.p.product_id })),
            ...(opts.shipping ? { shipping_methods: [{ name: "Standard", amount: opts.shipping }] } : {}),
            metadata: { created_by: STAFF },
          } as any,
        })
        const o: any = result
        // Medusa's order workflow keeps no tax lines of its own input: the persisted VAT lines (what a real checkout stores) are set through the order module.
        const orderSvc: any = c().resolve(Modules.ORDER)
        const { data: [full] } = await (c().resolve(ContainerRegistrationKeys.QUERY) as any).graph({ entity: "order", fields: ["id", "items.id", "shipping_methods.id"], filters: { id: o.id } })
        await orderSvc.setOrderLineItemTaxLines(o.id, full.items.map((i: any) => ({ item_id: i.id, ...VAT[0] })))
        if (full.shipping_methods?.length) await orderSvc.setOrderShippingMethodTaxLines(o.id, full.shipping_methods.map((m: any) => ({ shipping_method_id: m.id, ...VAT[0] })))
        await pg().raw(`update "order" set created_at = ?, updated_at = ? where id = ?`, [at("09:00", opts.day), at("09:00", opts.day), o.id])
        if (o.customer_id) await pg().raw(`update customer set first_name = 'Synthetic', last_name = 'Customer' where id = ?`, [o.customer_id])
        return o as { id: string; customer_id?: string; items: any[] }
      }

      /** A captured payment through the real payment tables (provider pp_system_default), dated, with its capture row. */
      async function pay(orderId: string, id: string, amount: number, when = at("10:00"), provider = "pp_system_default") {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, ?, ?)`, [`payses_${id}`, amount, money(amount), provider, pc.id, when, when])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, '{}', ?, ?, ?, ?, ?)`, [id, amount, money(amount), provider, pc.id, `payses_${id}`, when, when, when])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_qa_cashier', ?, ?)`, [`capt_${id}`, amount, money(amount), id, when, when])
        return { id, collection: pc.id as string }
      }
      const refundRow = (paymentId: string, id: string, amount: number, when = at("12:00")) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_qa_staff', 'succeeded', ?, ?)`, [id, amount, money(amount), paymentId, when, when])

      /**
       * Delivers everything the outbox would deliver for this business, at its real seam. `now` is later than every `notBefore` (a refund waits REFUND_SETTLE_MS), the
       * sender answers `applied` so dependants are released, and the row is read back by event id for `depends_on` and `tenant`. Returns the rows in delivery order.
       */
      async function dump(w: World, env: NodeJS.ProcessEnv = BASE): Promise<ExchangeRow[]> {
        const rows: ExchangeRow[] = []
        const send: Sender = async (_cfg, business, req) => {
          const [row] = await erp().listErpOutboxEvents({ event_id: String(req.event.event_id), tenant_id: w.tenantId }, { take: 1 })
          expect(row).toBeTruthy()
          expect(req.event).toEqual(row.payload)
          expect(business).toBe(row.erp_business_id)
          rows.push({ event_id: row.event_id, type: row.type, depends_on: [...(row.depends_on ?? [])], envelope: { tenant: row.tenant_id, erp_business: business, actor: req.actor, correlation_id: req.correlation_id }, payload: req.event as any })
          return { kind: "applied", document: `DOC-${rows.length}`, status: 200, duplicate: false }
        }
        const now = new Date(Date.now() + REFUND_SETTLE_MS + 60_000)
        for (let i = 0; i < 80; i++) {
          const r = await deliverDue(c(), { env, config: CFG, send, now, rand: () => 0.5 })
          if (!r.claimed) break
          expect(r.dead_lettered).toBe(0)
        }
        const left = await erp().listErpOutboxEvents({ tenant_id: w.tenantId }, { take: 500 })
        expect(left.filter((x: any) => x.status === "pending" || x.status === "sent")).toEqual([])
        KEPT[w.flow] = left.filter((x: any) => x.status !== "applied").map((x: any) => ({ status: x.status, reason: x.last_error_reason ?? null, type: x.type, event_id: x.event_id }))
        return rows
      }

      function emit(w: World, rows: ExchangeRow[]) {
        expect(rows.length).toBeGreaterThan(0)
        // What Core emits for this flow must be what the committed table (and so the committed file) says.
        expect(typeCounts(rows)).toEqual(PRODUCED_FLOWS.find((f) => f.flow === w.flow)!.counts)
        expect(new Set(rows.map((r) => r.envelope.erp_business)).size).toBe(1)
        const text = exchangeText({ exchange: 1, synthetic: true, source: exchangeSource(SHA, w.flow) }, rows)
        expect(harnessProblems(text)).toEqual([])
        if (OUT) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, `${w.flow}.jsonl`), text) }
        process.stdout.write(`[exchange] ${w.flow}: ${rows.length} rows: ${rows.map((r) => r.type).join(" ")}\n`)
        process.stdout.write(`[exchange] ${w.flow}: not delivered: ${JSON.stringify(KEPT[w.flow])}\n`)
        return text
      }

      const widget = (w: World) => product(w, `QA-XCHG-${++seq}-A`, "QA widget", 4.995)
      const gadget = (w: World) => product(w, `QA-XCHG-${++seq}-B`, "QA gadget", 12.5)

      it("sale-payment: order.invoiced and payment.captured (masters first)", async () => {
        const w = await world("sale-payment")
        await registration(w)
        const p1 = await widget(w), p2 = await gadget(w)
        const o = await order(w, [{ p: p1, qty: 2 }, { p: p2, qty: 1 }], { shipping: 0.5 })
        expect((await emitOrderInvoiced(c(), o.id, "corr_qa_sale_0001", BASE)).status).toBe("created")
        await pay(o.id, "pay_qa_sale_1", await totalOf(o.id))
        expect((await emitPaymentCaptured(c(), "pay_qa_sale_1", "corr_qa_sale_0002", BASE)).map((x: any) => x.status)).toEqual(["created"])
        const rows = await dump(w)
        emit(w, rows)
        expect(rows.some((r) => r.type === "payment.captured")).toBe(true)
        expect(classifyResponse(200, { ok: true, document: "x" }).kind).toBe("applied")
      })

      it("standalone-refund: a refund with no return or cancellation (invoice_ref and tax_lines), standalone-refund flag on this env only", async () => {
        const w = await world("standalone-refund")
        await registration(w)
        const p1 = await widget(w), p2 = await gadget(w)
        const o = await order(w, [{ p: p1, qty: 2 }, { p: p2, qty: 1 }])
        await emitOrderInvoiced(c(), o.id, "corr_qa_sref_0001", ON)
        await pay(o.id, "pay_qa_sref_1", await totalOf(o.id))
        await emitPaymentCaptured(c(), "pay_qa_sref_1", "corr_qa_sref_0002", ON)
        await refundRow("pay_qa_sref_1", "refund_qa_sref_1", 5)
        const r = await emitPaymentRefunded(c(), "pay_qa_sref_1", "corr_qa_sref_0003", ON)
        expect(r.map((x: any) => x.status)).toEqual(["created"])
        const rows = await dump(w, ON)
        const refund = rows.find((x) => x.type === "payment.refunded")!
        expect(refund.payload.invoice_ref).toBeTruthy()
        expect(refund.payload.tax_lines).toBeTruthy()
        emit(w, rows)
      })

      /** A real Medusa return of `qty` units of the order's first line, received. */
      async function receivedReturn(orderId: string, lineIndex: number, qty: number, when = at("11:00")) {
        const orderSvc: any = c().resolve(Modules.ORDER)
        const query: any = c().resolve(ContainerRegistrationKeys.QUERY)
        const { data: [o] } = await query.graph({ entity: "order", fields: ["id", "items.id"], filters: { id: orderId } })
        const item = o.items[lineIndex]
        const [ret] = await orderSvc.createReturns([{ order_id: orderId, order_version: 1, status: "received", requested_at: when, received_at: when, items: [{ item_id: item.id, quantity: qty, received_quantity: qty }] }])
        await pg().raw(`update "return" set created_at = ?, updated_at = ? where id = ?`, [when, when, ret.id])
        return ret.id as string
      }

      it("return: a received return becomes a credit note, then the refund that pays it", async () => {
        const w = await world("return")
        await registration(w)
        const p1 = await widget(w), p2 = await gadget(w)
        const o = await order(w, [{ p: p1, qty: 2 }, { p: p2, qty: 1 }])
        await emitOrderInvoiced(c(), o.id, "corr_qa_ret_0001", ON)
        await pay(o.id, "pay_qa_ret_1", await totalOf(o.id))
        await emitPaymentCaptured(c(), "pay_qa_ret_1", "corr_qa_ret_0002", ON)
        const retId = await receivedReturn(o.id, 0, 1)
        expect((await emitOrderReturned(c(), o.id, retId, "corr_qa_ret_0003", ON)).status).toBe("created")
        await refundRow("pay_qa_ret_1", "refund_qa_ret_1", 5.495)
        await emitPaymentRefunded(c(), "pay_qa_ret_1", "corr_qa_ret_0004", ON)
        const rows = await dump(w, ON)
        const types = rows.map((x) => x.type)
        expect(types.indexOf("order.returned")).toBeLessThan(types.indexOf("payment.refunded"))
        expect(rows.find((x) => x.type === "payment.refunded")!.payload.invoice_ref).toBeUndefined()
        emit(w, rows)
      })

      it("cancellation: a cancelled paid order (credit note, then its refund) and a cancelled unpaid order; plain cancellation (the amount-aware wire is not on this base)", async () => {
        const w = await world("cancellation")
        await registration(w)
        const p1 = await widget(w), p2 = await gadget(w)
        const paid = await order(w, [{ p: p1, qty: 1 }, { p: p2, qty: 1 }])
        const unpaid = await order(w, [{ p: p1, qty: 3 }], { email: "synthetic.shopper2@example.com" })
        for (const [i, o] of [paid, unpaid].entries()) await emitOrderInvoiced(c(), o.id, `corr_qa_can_000${i + 1}`, ON)
        const paidTotal = await totalOf(paid.id)
        await pay(paid.id, "pay_qa_can_1", paidTotal)
        await emitPaymentCaptured(c(), "pay_qa_can_1", "corr_qa_can_0003", ON)
        for (const o of [paid, unpaid]) await pg().raw(`update "order" set status = 'canceled', canceled_at = ?, updated_at = ? where id = ?`, [at("11:00"), at("11:00"), o.id])
        for (const [i, o] of [paid, unpaid].entries()) expect((await emitOrderCancelled(c(), o.id, `corr_qa_can_001${i}`, ON)).status).toBe("created")
        await refundRow("pay_qa_can_1", "refund_qa_can_1", paidTotal)
        await emitPaymentRefunded(c(), "pay_qa_can_1", "corr_qa_can_0012", ON)
        const rows = await dump(w, ON)
        expect(rows.filter((x) => x.type === "order.cancelled")).toHaveLength(2)
        emit(w, rows)
      })

      it("payment-reversal: an offline receipt and its reversal (receipt cancelled, invoice outstanding again)", async () => {
        const w = await world("payment-reversal")
        await registration(w)
        const p1 = await widget(w)
        const o = await order(w, [{ p: p1, qty: 2 }])
        await emitOrderInvoiced(c(), o.id, "corr_qa_rev_0001", ON)
        const owed = await totalOf(o.id)
        await pay(o.id, "pay_qa_rev_1", owed)
        const rec = "payrec_qa_rev_original"
        const cols = `(id, tenant_id, target_type, target_id, kind, method, amount, raw_amount, currency_code, received_at, note, source, recorded_by, medusa_payment_id, medusa_capture_id, created_at, updated_at)`
        await pg().raw(`insert into foulad_payment_record ${cols} values (?, ?, 'order', ?, 'payment', 'cash_in_store', ?, ?::jsonb, 'bhd', ?, 'Cash at the counter', 'manual', 'user_qa_cashier', 'pay_qa_rev_1', 'capt_pay_qa_rev_1', ?, ?)`, [rec, w.tenantId, o.id, owed, money(owed), at("10:00"), at("10:00"), at("10:00")])
        await emitPaymentCaptured(c(), "pay_qa_rev_1", "corr_qa_rev_0002", ON)
        const rev = "payrec_qa_rev_reversal"
        await pg().raw(`insert into foulad_payment_record ${cols.replace("medusa_capture_id,", "medusa_capture_id, reverses_id,")} values (?, ?, 'order', ?, 'reversal', 'cash_in_store', ?, ?::jsonb, 'bhd', ?, 'Recorded on the wrong order', 'manual', 'user_qa_owner', 'pay_qa_rev_1', 'capt_pay_qa_rev_1', ?, ?, ?)`, [rev, w.tenantId, o.id, owed, money(owed), at("12:00"), rec, at("12:00"), at("12:00")])
        await pg().raw(`update foulad_payment_record set reversed_by_id = ? where id = ?`, [rev, rec])
        expect((await emitPaymentReversed(c(), rev, "corr_qa_rev_0003", ON)).status).toBe("created")
        const rows = await dump(w, ON)
        expect(rows.map((x) => x.type).slice(-3)).toEqual(["order.invoiced", "payment.captured", "payment.reversed"])
        emit(w, rows)
      })

      /** A capability call as a person of the business (the real pipeline, permissions and idempotency). */
      const asOwner = (w: World) => ({ type: "user" as const, id: `user_qa_owner_${w.flow}`.slice(0, 60), scopes: "*" as const, platformAdmin: false, memberships: { [w.tenantId]: "owner" as const } })
      const cap = async (w: World, capability: string, input: any, key: string) => {
        const r: any = await invoke(c(), asOwner(w), { capability, tenant: w.tenant.tenant.handle, input, idempotency_key: `qa-xchg-${w.flow}-${key}` }, { channel: "test" } as any)
        if (!r.ok) throw new Error(`${capability} refused: ${JSON.stringify(r.error)}`)
        return r.data
      }

      it("bank-statement-import: a bank account and a statement with deposits and withdrawals", async () => {
        const w = await world("bank-statement-import")
        await cap(w, "finance.bank_accounts.upsert", { code: "QA-MAIN", account_name: "QA Main Account", bank_name: "QA Test Bank", is_default: true }, "acct")
        await cap(w, "finance.bank_statements.import", { bank_account_code: "QA-MAIN", lines: [
          { date: "2026-12-18", description: "Card settlement QA-0001", reference: "QA-STL-0001", deposit: "120.500" },
          { date: "2026-12-19", description: "Supplier transfer QA-0002", reference: "QA-TRF-0002", withdrawal: "45.250" },
          { date: "2026-12-20", description: "Bank charge QA-0003", reference: "QA-FEE-0003", withdrawal: "1.500" },
        ] }, "stmt")
        const rows = await dump(w)
        expect(rows.map((x) => x.type)).toEqual(["bank_account.upserted", "bank.statement_imported"])
        emit(w, rows)
      })

      it("purchase: supplier, bill, payment from the bank account, return and the supplier's refund", async () => {
        const w = await world("purchase")
        const p1 = await widget(w)
        await emitProductMasterFor(w, p1.product_id)
        await cap(w, "finance.bank_accounts.upsert", { code: "QA-MAIN", account_name: "QA Main Account", bank_name: "QA Test Bank", is_default: true }, "acct")
        await cap(w, "finance.purchases.suppliers.upsert", { supplier_id: "sup_qa_gulf", name_en: "QA Gulf Supplies WLL" }, "sup")
        const bill = await cap(w, "finance.purchases.invoice", { date: "2026-12-10", supplier_id: "sup_qa_gulf", supplier_name: "QA Gulf Supplies WLL", bill_no: "QA-BILL-0001", lines: [{ sku: p1.sku, qty: "10", price: "2.500" }] }, "bill")
        await cap(w, "finance.purchases.pay", { date: "2026-12-12", purchase_event_id: bill.event_id, amount: "20.000", paid_from: "bank" }, "pay")
        const ret = await cap(w, "finance.purchases.return", { date: "2026-12-14", purchase_event_id: bill.event_id, lines: [{ sku: p1.sku, qty: "2" }], reason: "damaged" }, "ret")
        await cap(w, "finance.purchases.refund", { date: "2026-12-16", purchase_return_event_id: ret.event_id, amount: "5.000", paid_to: "bank" }, "ref")
        const rows = await dump(w)
        expect(rows.map((x) => x.type)).toEqual(expect.arrayContaining(["supplier.upserted", "purchase.invoiced", "purchase.paid", "purchase.returned", "purchase.refunded"]))
        emit(w, rows)
      })

      async function emitProductMasterFor(w: World, productId: string) {
        await emitProductMaster(c(), productId, { env: BASE })
        void w
      }

      it("settlement: a card sale, the provider's payout into the bank and a chargeback (chargeback.resolved and the extended payout are held by Core and not delivered)", async () => {
        const w = await world("settlement")
        await registration(w)
        const p1 = await gadget(w)
        const o = await order(w, [{ p: p1, qty: 2 }])
        await emitOrderInvoiced(c(), o.id, "corr_qa_stl_0001", BASE)
        const charged = await totalOf(o.id)
        await pay(o.id, "pay_qa_stl_1", charged, at("10:00"), "pp_tap_sedra")
        await emitPaymentCaptured(c(), "pay_qa_stl_1", "corr_qa_stl_0002", BASE)
        expect((await emitPayoutSettled(c(), w.tenantId, { provider: "tap", reference: "QA-PAYOUT-0001", amount: (charged - 0.75).toFixed(3), settled_at: at("09:00", "2026-12-21") }, SYSTEM, BASE)).status).toBe("created")
        expect((await emitChargebackOpened(c(), w.tenantId, { id: "qa_dispute_0001", order_id: o.id, provider: "tap", amount: charged.toFixed(3), fee: "1.000", opened_at: at("09:00", "2026-12-22") }, SYSTEM, BASE)).status).toBe("created")
        const rows = await dump(w)
        emit(w, rows)
      })

      it("inventory: receipt, adjustment, count and reversal of the movement ledger, released from the erp_not_deployed hold by the real release path", async () => {
        const w = await world("inventory")
        const p1 = await widget(w)
        await emitProductMasterFor(w, p1.product_id)
        const base = { tenantId: w.tenantId, inventoryItemId: "iitem_qa_xchg_0001", locationId: "sloc_qa_xchg_0001", sku: p1.sku, variantId: p1.variant_id, actor: { type: "user" as const, id: "user_qa_stock" } }
        const mv = (n: number, over: any) => recordMovement(c(), { ...base, movementId: `mv_qa_xchg_000${n}`, sourceRef: `qa:src:000${n}`, effectiveAt: new Date(at("09:00", `2026-12-${14 + n}`)), ...over }, INV)
        expect((await mv(1, { type: "adjustment", reason: "received", quantity: 20, stockBefore: 0, stockAfter: 20 })).status).toBe("created")
        expect((await mv(2, { type: "adjustment", reason: "damaged", quantity: -2, stockBefore: 20, stockAfter: 18 })).status).toBe("created")
        expect((await mv(3, { type: "adjustment", reason: "count", quantity: 1, stockBefore: 18, stockAfter: 19 })).status).toBe("created")
        const adj = await mv(4, { type: "adjustment", reason: "correction", quantity: -3, stockBefore: 19, stockAfter: 16 })
        expect(adj.status).toBe("created")
        // The same call reverseMovement makes (it stamps the reversal with the clock, which would tie the file to the time of day of the run), with the stamp pinned.
        const o4 = (adj as any).row
        const rev = await recordMovement(c(), { tenantId: w.tenantId, movementId: `rev_${o4.movement_id}`, type: o4.type, reason: "reversal", sourceRef: o4.source_ref, variantId: o4.variant_id, sku: o4.sku, inventoryItemId: o4.inventory_item_id, locationId: o4.location_id, quantity: -Number(o4.quantity), reverses: o4.movement_id, effectiveAt: new Date(at("09:00", "2026-12-19")), actor: { type: "user", id: "user_qa_stock" } }, INV)
        expect(rev.status).toBe("created")
        const preview = await releaseHeldEvents(c(), { tenantId: w.tenantId, reasons: [HELD_NOT_DEPLOYED], dryRun: true, env: INV })
        expect(preview.event_ids.length).toBe(5)
        const done = await releaseHeldEvents(c(), { tenantId: w.tenantId, reasons: [HELD_NOT_DEPLOYED], eventIds: preview.event_ids, digest: preview.digest, by: "user_qa_platform", env: INV })
        expect(done.released).toBe(5)
        const rows = await dump(w, INV)
        emit(w, rows)
      })

      it("consumer: every answer of a result file goes through classifyResponse and the real outbox transitions, and the row ends in the state Core's mapping states", async () => {
        const dir = path.resolve(__dirname, "..", "..", "src", "lib", "foulad", "erp", "__tests__", "fixtures")
        const { rows } = parseExchange(fs.readFileSync(path.join(dir, "erp-exchange-consumer.jsonl"), "utf8"))
        const { lines } = parseResults(fs.readFileSync(path.join(dir, "erp-exchange-consumer.result.jsonl"), "utf8"))
        const w = await world("consumer")
        for (const r of rows) {
          const q = await enqueueErpEvent(c(), { tenantId: w.tenantId, type: r.type as any, eventId: r.event_id, sourceId: r.event_id, event: r.payload, actor: SYSTEM, dependsOn: r.depends_on }, BASE)
          expect(q.status).toBe("created")
        }
        const sent: string[] = []
        const send: Sender = async (_cfg, _business, req) => {
          const id = String(req.event.event_id)
          sent.push(id)
          const line = lines.find((l) => l.event_id === id)!
          return classifyResponse(line.http_status!, line.body)
        }
        const now = new Date(Date.now() + 10 * 60_000)
        for (let i = 0; i < 10; i++) if (!(await deliverDue(c(), { env: BASE, config: CFG, send, now, rand: () => 0.5 })).claimed) break
        for (const line of lines) {
          const [row] = await erp().listErpOutboxEvents({ event_id: line.event_id, tenant_id: w.tenantId }, { take: 1 })
          const core = coreStateOf(line)
          // The real row and the mapping agree: the mapping is what the consumer script prints.
          if (core.status === "untouched") {
            expect(sent).not.toContain(line.event_id)
            expect(row).toMatchObject({ status: "pending", attempts: 0, last_error_reason: null })
          } else if (core.status === "applied") {
            expect(row).toMatchObject({ status: "applied", last_http_status: line.http_status })
            expect(!!row.meta?.erp_duplicate).toBe(core.duplicate === true)
          } else if (core.status === "failed_permanent") {
            expect(row).toMatchObject({ status: "failed_permanent", last_error_reason: core.reason, last_http_status: line.http_status })
            expect(row.meta?.erp_code).toBe((line.body as any).code)
          } else {
            expect(row).toMatchObject({ status: "pending", last_error_reason: core.reason, last_http_status: line.http_status })
            if (core.hold) expect(row.meta?.registration_hold).toMatchObject({ code: core.hold.replace("registration_hold:", "") })
            expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(now.getTime())
          }
        }
        // A held row keeps the dependants waiting; a dead letter is never sent again.
        expect(sent).not.toContain("pay_synth_cons_d:captured")
        expect(sent).not.toContain("pay_synth_cons_b:captured")
        expect(sent.filter((x) => x === "ord_synth_cons_b:invoiced")).toHaveLength(1)
      })

      // TODO(bank allocation): bank.allocated, bank.allocation_reversed and bank.allocation_corrected live on feat/bank-statement-allocation (#393, being reworked) and are NOT on
      // this base. Its exchange file already exists there (src/lib/foulad/erp/__tests__/fixtures/erp-exchange-bank-allocation.jsonl, produced by
      // erp-bank-allocation-conformance.unit.spec.ts). When #393 lands, add a flow here with the same pattern: world("bank-allocation"), the bank account and statement of
      // the bank-statement-import flow, the sale-payment rows it allocates against, the real allocation capability, then `emit(w, await dump(w))`. No emitter is implemented here.
      it.skip("bank-allocation: pending feat/bank-statement-allocation (#393)", () => undefined)
    })
  },
})
