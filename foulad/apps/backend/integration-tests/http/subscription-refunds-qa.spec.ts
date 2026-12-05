import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { publicCatalogue } from "../../src/lib/foulad/commercial-catalogue"
import { BILLING_MODULE } from "../../src/modules/billing"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { voidInvoice } from "../../src/lib/foulad/billing"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { createInvoice, ensureAccount, platformRevenue } from "../../src/lib/foulad/billing"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { QA_SESSION_PROVIDER } from "../../src/lib/foulad/qa-auth"
import { changeSubscription, subscriptionView } from "../../src/lib/foulad/subscriptions/service"
import { handleTapWebhook } from "../../src/lib/foulad/subscriptions/tap-flow"
import { requestRefund } from "../../src/lib/foulad/subscriptions/refunds"
import { qaAdvanceBusiness } from "../../src/lib/foulad/subscriptions/qa-advance"
import { setTapBillingTransport, TapTransportError } from "../../src/lib/foulad/subscriptions/tap-billing"
import { tapHashString } from "../../src/lib/foulad/gateways/tap"

jest.setTimeout(240 * 1000)

const KEY = "sk_test_" + "a".repeat(24)
const DAY = 86_400_000
const T0 = new Date("2026-12-10T09:00:00Z")
const fmt = (n: number) => n.toFixed(3)
const at = (days: number, from = T0) => new Date(from.getTime() + days * DAY)

/**
 * A stateful in-memory Tap with refunds (never the network). Hosted charges stay INITIATED until the test pays them;
 * saved-method charges are CAPTURED at once. `POST /v2/refunds` answers with `state.refundStatus`; a portal refund and a
 * reversed charge (chargeback) can be staged.
 */
function fakeTap() {
  const charges = new Map<string, any>()
  const refunds = new Map<string, any>()
  const byIdem = new Map<string, string>()
  const refundByIdem = new Map<string, string>()
  const calls: Array<{ method: string; path: string; body?: any }> = []
  let seq = 0
  const state = { refundStatus: "REFUNDED", feeRefund: null as string | null, down: false, mitStatus: "CAPTURED", alreadyRefunded: false, loseRefundAnswer: false, replayDeclines: false }
  const transport = async (r: { method: string; path: string; body?: any; secret_key: string }) => {
    calls.push({ method: r.method, path: r.path, body: r.body })
    if (state.down) throw new TapTransportError("down")
    if (r.method === "POST" && r.path === "/v2/tokens") return { status: 200, ok: true, json: { id: `tok_${++seq}` } }
    if (r.method === "POST" && r.path === "/v2/charges") {
      const b = r.body
      const prior = byIdem.get(b.reference.idempotent)
      if (prior) return { status: 200, ok: true, json: charges.get(prior) }
      const id = `chg_${++seq}`
      const merchantInitiated = b.customer_initiated === false
      const ch: any = {
        id, object: "charge", live_mode: false, amount: b.amount, currency: b.currency, metadata: b.metadata, reference: b.reference, customer_initiated: b.customer_initiated,
        status: merchantInitiated ? state.mitStatus : "INITIATED", transaction: { url: `https://tap.test/pay/${id}`, created: "1765357200000" },
        customer: merchantInitiated ? b.customer : undefined, payment_agreement: merchantInitiated ? b.payment_agreement : undefined, source: { payment_method: "VISA" },
      }
      charges.set(id, ch); byIdem.set(b.reference.idempotent, id)
      return { status: 200, ok: true, json: ch }
    }
    if (r.method === "POST" && r.path === "/v2/refunds") {
      const b = r.body
      if (!charges.has(b.charge_id)) return { status: 404, ok: false, json: { errors: [{ description: "charge not found" }] } }
      if (state.alreadyRefunded) return { status: 400, ok: false, json: { errors: [{ description: "Charge is already refunded" }] } }
      const idem = b.reference?.idempotent
      if (idem && refundByIdem.has(idem)) {
        // Tap answers a repeated idempotent reference with the original refund; with replayDeclines it declines the repeat instead.
        if (state.replayDeclines) return { status: 400, ok: false, json: { errors: [{ description: "Charge is already refunded" }] } }
        return { status: 200, ok: true, json: refunds.get(refundByIdem.get(idem)!) }
      }
      const id = `re_${++seq}`
      const re: any = { id, object: "refund", live_mode: false, charge_id: b.charge_id, amount: b.amount, currency: b.currency, reason: b.reason, reference: b.reference, metadata: b.metadata, status: state.refundStatus, created: "1765357300000", ...(state.feeRefund ? { fee_refunded_amount: state.feeRefund } : {}) }
      refunds.set(id, re)
      if (idem) refundByIdem.set(idem, id)
      if (state.loseRefundAnswer) { state.loseRefundAnswer = false; throw new TapTransportError("answer lost") }
      return { status: 200, ok: true, json: re }
    }
    let m = /^\/v2\/charges\/(.+)$/.exec(r.path)
    if (r.method === "GET" && m) return charges.has(m[1]) ? { status: 200, ok: true, json: charges.get(m[1]) } : { status: 404, ok: false, json: { errors: [{ description: "not found" }] } }
    m = /^\/v2\/refunds\/(.+)$/.exec(r.path)
    if (r.method === "GET" && m) return refunds.has(m[1]) ? { status: 200, ok: true, json: refunds.get(m[1]) } : { status: 404, ok: false, json: { errors: [{ description: "not found" }] } }
    return { status: 404, ok: false, json: {} }
  }
  const pay = (id: string) => {
    const ch = charges.get(id)
    ch.status = "CAPTURED"; ch.customer = { id: "cus_1" }; ch.card = { id: "card_1", brand: "VISA", last_four: "4242" }; ch.payment_agreement = { id: "agr_1" }
    return ch
  }
  const sign = (body: any) => ({ headers: { hashstring: crypto.createHmac("sha256", KEY).update(tapHashString(body)).digest("hex") }, body })
  const chargeHook = (ch: any) => sign({ id: ch.id, amount: ch.amount, currency: ch.currency, status: ch.status, reference: ch.reference, transaction: ch.transaction, metadata: ch.metadata })
  const refundHook = (re: any) => sign({ id: re.id, object: "refund", amount: re.amount, currency: re.currency, status: re.status, charge_id: re.charge_id, created: re.created, reference: re.reference, metadata: re.metadata })
  /** A refund made in Tap's own dashboard: no metadata, no merchant reference. */
  const portalRefund = (chargeId: string, amount: number) => {
    const id = `re_${++seq}`
    const re = { id, object: "refund", live_mode: false, charge_id: chargeId, amount, currency: "BHD", reason: "dashboard", status: "REFUNDED", created: "1765357400000" }
    refunds.set(id, re)
    return re
  }
  return { transport, charges, refunds, calls, state, pay, chargeHook, refundHook, portalRefund }
}

/**
 * Refunds, chargebacks, credit notes and QA time control on real Postgres with a fake Tap.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer, api }) => {
    describe("subscription refunds and QA time control", () => {
      let shop: any
      let tap: ReturnType<typeof fakeTap>
      let n = 0
      const c = () => getContainer()
      const billing = () => c().resolve(BILLING_MODULE) as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const invoices = (f: any = {}, tenant = shop) => billing().listBillingInvoices({ tenant_id: tenant.tenant.id, ...f }, { take: 100, order: { created_at: "ASC" } })
      const ledger = (tenant = shop) => billing().listBillingLedgerEntries({ tenant_id: tenant.tenant.id }, { take: 100 })
      const refundRows = () => billing().listBillingRefunds({ tenant_id: shop.tenant.id }, { take: 100 })
      const creditNotes = () => invoices({ kind: "credit_note" })
      const owner = () => ({ type: "user" as const, id: "user_it_ref_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      const run = (actor: any, capability: string, input: any, tenant = shop.tenant.handle, channel: "app" | "mcp" = "app") =>
        invokeCapability(c(), actor, { capability, tenant, input, idempotency_key: `it-ref-${++n}-${Date.now()}` }, { channel }) as Promise<any>
      const refund = (invoiceId: string, body: { amount?: string; reason?: string; end_subscription?: boolean }, key = `refund-key-${++n}-${Date.now()}`, now = at(1)) =>
        requestRefund(c(), invoiceId, { reason: "customer asked", end_subscription: false, ...body }, { key, actor: "user:admin_it", now })

      /** Pro monthly through a hosted Tap page paid by the customer (a saved card is left). Returns the paid invoice and the charge. */
      const subscribePro = async (tenant = shop, now = T0) => {
        const a = (await billing().listBillingAccounts({ tenant_id: tenant.tenant.id }, { take: 1 }))[0]
        await billing().updateBillingAccounts({ id: a.id, trials_used: { ...(a.trials_used ?? {}), pro: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), tenant.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: `buy-${++n}`, now })
        const ch = tap.pay((r.change.instruction as any).charge_id)
        const { headers, body } = tap.chargeHook(ch)
        expect(await handleTapWebhook(c(), headers, body, now)).toMatchObject({ result: "paid" })
        const [inv] = await invoices({ status: "paid", kind: "initial" }, tenant)
        return { inv, ch }
      }

      beforeAll(() => { process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY })
      afterAll(() => { delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY; setTapBillingTransport() })
      beforeEach(async () => {
        tap = fakeTap()
        setTapBillingTransport(tap.transport as any)
        await seedCommercialPackages(c())
        shop = await provisionTenant(c(), { handle: `ref-shop-${Date.now()}-${++n}`, name: "Refund Shop", currency_code: "bhd" } as any)
        await ensureAccount(c(), shop.tenant.id)
      })

      /* ---------------------------------------------------------------- refunds */

      it("a partial refund records a credit note, a ledger reversal and a Tap refund, and leaves the entitlements alone", async () => {
        const { inv, ch } = await subscribePro()
        const r = await refund(inv.id, { amount: "3.000", end_subscription: false })
        expect(r.replayed).toBe(false)
        expect(r.refund).toMatchObject({ status: "succeeded", amount: "3.000", currency_code: "bhd", source: "admin", subscription_ended: false, provider_status: "REFUNDED" })
        expect(tap.calls.filter((x) => x.path === "/v2/refunds" && x.method === "POST")).toHaveLength(1)
        expect(tap.calls.find((x) => x.path === "/v2/refunds" && x.method === "POST")!.body).toMatchObject({ charge_id: ch.id, amount: 3, currency: "BHD", reason: "customer asked" })

        // Credit note: an invoice row of kind credit_note, negative total, referencing the paid invoice, numbered sequentially.
        expect(r.credit_note).toMatchObject({ kind: "credit_note", status: "paid", total: "-3.000", credit_for_invoice_id: inv.id, provider: "tap", currency_code: "bhd", refund_status: null })
        expect(r.credit_note!.number).toMatch(/^SDR-TCN-\d{5}$/)
        expect(Number(r.credit_note!.subtotal) + Number(r.credit_note!.tax)).toBeCloseTo(-3, 6)
        // The ledger reversal is negative; no fee is adjusted because Tap reported none.
        const rev = (await ledger()).filter((e: any) => e.kind === "refund")
        expect(rev).toHaveLength(1)
        expect(rev[0]).toMatchObject({ amount: "-3.000", reference: r.refund.provider_refund_id, provider: "tap", invoice_id: inv.id, fee_amount: null, fee_source: null })
        // The paid invoice reports what was refunded.
        const [after] = await invoices({ id: inv.id })
        expect(after).toMatchObject({ status: "paid", refunded_total: "3.000" })
        // Entitlements stay (end_subscription false, not the full amount).
        expect(await subscriptionView(c(), shop.tenant.id, at(1))).toMatchObject({ plan: { code: "pro" }, status: "active" })
      })

      it("replays the same Idempotency-Key without a second refund, refuses the key for a different request", async () => {
        const { inv } = await subscribePro()
        const first = await refund(inv.id, { amount: "2.000" }, "same-key-0001")
        const again = await refund(inv.id, { amount: "2.000" }, "same-key-0001")
        expect(again.replayed).toBe(true)
        expect(again.refund.id).toBe(first.refund.id)
        expect(tap.calls.filter((x) => x.path === "/v2/refunds" && x.method === "POST")).toHaveLength(1)
        expect(await creditNotes()).toHaveLength(1)
        await expect(refund(inv.id, { amount: "2.500" }, "same-key-0001")).rejects.toMatchObject({ code: "idempotency_conflict" })
        await expect(requestRefund(c(), inv.id, { reason: "x y z", end_subscription: false }, { key: "short", actor: "u" })).rejects.toMatchObject({ details: { reason: "idempotency_key_required" } })
        // Concurrent identical requests produce one refund.
        const [x, y] = await Promise.all([refund(inv.id, { amount: "1.000" }, "same-key-0002"), refund(inv.id, { amount: "1.000" }, "same-key-0002")])
        expect(x.refund.id).toBe(y.refund.id)
        expect(await refundRows()).toHaveLength(2)
      })

      it("never refunds more than the paid amount less earlier refunds", async () => {
        const { inv } = await subscribePro()
        const total = inv.total as string
        await refund(inv.id, { amount: "3.000" })
        const left = (Number(total) - 3).toFixed(3)
        const tooMuch = (Number(left) + 0.001).toFixed(3)
        await expect(refund(inv.id, { amount: tooMuch })).rejects.toMatchObject({ details: { reason: "refund_exceeds_paid", refundable: left } })
        await expect(refund(inv.id, { amount: "0.000" })).rejects.toMatchObject({ details: { reason: "nothing_to_refund" } })
        await expect(refund(inv.id, { amount: "1.0001" })).rejects.toMatchObject({ details: { reason: "invalid_amount" } })
        // Exactly the rest is allowed; then nothing is left.
        const rest = await refund(inv.id, { amount: left })
        expect(rest.refund.status).toBe("succeeded")
        await expect(refund(inv.id, {})).rejects.toMatchObject({ details: { reason: "nothing_to_refund" } })
        expect((await invoices({ id: inv.id }))[0]).toMatchObject({ refunded_total: Number(total).toFixed(3) })
        const nums = (await creditNotes()).map((x: any) => Number(String(x.number).split("-").pop()))
        expect(nums[1]).toBe(nums[0] + 1)
        // Only a paid Tap invoice can be refunded: not an unpaid one, not a credit note.
        await expect(refund((await creditNotes())[0].id, { amount: "1.000" })).rejects.toMatchObject({ details: { reason: "invalid_state" } })
      })

      it("a full refund of the latest paid period ends it (fall back to Start, nothing deleted), whatever end_subscription says", async () => {
        const { inv } = await subscribePro()
        const r = await refund(inv.id, { end_subscription: false })
        expect(r.refund).toMatchObject({ status: "succeeded", amount: inv.total, subscription_ended: true })
        expect(await subscriptionView(c(), shop.tenant.id, at(1))).toMatchObject({ plan: { code: "start" }, status: "complimentary" })
        expect((await invoices({ id: inv.id }))[0]).toMatchObject({ refunded_total: inv.total })
        expect((await invoices({ id: inv.id }))[0].status).toBe("paid")
        const events = await billing().listBillingSubscriptionEvents({ tenant_id: shop.tenant.id, type: "refunded" }, { take: 10 })
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({ outcome: "applied", to_plan_code: "start" })
      })

      it("a partial refund with end_subscription true ends the paid period; false does not", async () => {
        const { inv } = await subscribePro()
        await refund(inv.id, { amount: "1.000", end_subscription: false })
        expect((await subscriptionView(c(), shop.tenant.id, at(1))).plan.code).toBe("pro")
        const r = await refund(inv.id, { amount: "1.000", end_subscription: true })
        expect(r.refund.subscription_ended).toBe(true)
        expect((await subscriptionView(c(), shop.tenant.id, at(1))).plan.code).toBe("start")
      })

      it("a pending Tap refund records nothing until the verified webhook (or a replay) re-reads it as succeeded", async () => {
        const { inv } = await subscribePro()
        tap.state.refundStatus = "PENDING"
        const pending = await refund(inv.id, { amount: "2.000" }, "pending-key-001")
        expect(pending.refund).toMatchObject({ status: "pending", credit_note_id: null })
        expect(pending.credit_note).toBeNull()
        expect(await creditNotes()).toHaveLength(0)
        expect((await ledger()).filter((e: any) => e.kind === "refund")).toHaveLength(0)
        // The pending refund holds its amount: it cannot be refunded twice.
        const total = Number(inv.total)
        await expect(refund(inv.id, { amount: (total - 1).toFixed(3) })).rejects.toMatchObject({ details: { reason: "refund_exceeds_paid" } })

        const re = [...tap.refunds.values()][0]
        re.status = "REFUNDED"
        // A bad hash is refused; a good one reconciles.
        const bad = tap.refundHook(re)
        await expect(handleTapWebhook(c(), { hashstring: "0".repeat(64) }, bad.body, at(1))).rejects.toMatchObject({ details: { reason: "invalid_signature" } })
        const ok = await handleTapWebhook(c(), bad.headers, bad.body, at(1))
        expect(ok).toMatchObject({ received: true, result: "succeeded", invoice_id: inv.id })
        expect(await creditNotes()).toHaveLength(1)
        expect((await ledger()).filter((e: any) => e.kind === "refund")).toHaveLength(1)
        // Replays change nothing: the webhook, and the admin's own retry.
        expect(await handleTapWebhook(c(), bad.headers, bad.body, at(1))).toMatchObject({ result: "replayed" })
        expect((await refund(inv.id, { amount: "2.000" }, "pending-key-001")).replayed).toBe(true)
        expect(await creditNotes()).toHaveLength(1)
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("2.000")
      })

      it("a refund whose amount differs from our record is never applied", async () => {
        const { inv } = await subscribePro()
        tap.state.refundStatus = "PENDING"
        await refund(inv.id, { amount: "2.000" }, "mismatch-key-1")
        const re = [...tap.refunds.values()][0]
        re.status = "REFUNDED"; re.amount = 5
        const h = tap.refundHook(re)
        const r = await handleTapWebhook(c(), h.headers, h.body, at(1))
        expect(r).toMatchObject({ result: "pending", reason: "amount_mismatch" })
        expect(await creditNotes()).toHaveLength(0)
      })

      it("a refund made in Tap's dashboard is reconciled from its verified webhook, once", async () => {
        const { inv, ch } = await subscribePro()
        const re = tap.portalRefund(ch.id, Number(inv.total))
        const h = tap.refundHook(re)
        const r = await handleTapWebhook(c(), h.headers, h.body, at(2))
        expect(r).toMatchObject({ received: true, result: "succeeded" })
        const rows = await refundRows()
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ source: "provider_refund", provider_refund_id: re.id, status: "succeeded", subscription_ended: true })
        expect(await creditNotes()).toHaveLength(1)
        expect(await subscriptionView(c(), shop.tenant.id, at(2))).toMatchObject({ plan: { code: "start" } })
        expect(await handleTapWebhook(c(), h.headers, h.body, at(2))).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(1)
        // A refund for a charge we do not know is acknowledged and ignored, never guessed.
        const stray = tap.portalRefund("chg_unknown", 1)
        const hs = tap.refundHook(stray)
        tap.charges.set("chg_unknown", { id: "chg_unknown" })
        expect(await handleTapWebhook(c(), hs.headers, hs.body, at(2))).toMatchObject({ result: "ignored", reason: "invoice_not_found" })
      })

      it("a refund whose own metadata names another business is refused (tenant_mismatch)", async () => {
        const { inv, ch } = await subscribePro()
        const re = tap.portalRefund(ch.id, 1) as any
        re.metadata = { tenant_id: "ten_somebody_else" }
        const h = tap.refundHook(re)
        await expect(handleTapWebhook(c(), h.headers, h.body, at(2))).rejects.toMatchObject({ details: { reason: "tenant_mismatch" } })
        expect(await creditNotes()).toHaveLength(0)
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("0")
      })

      it("a chargeback (a charge Tap reports as reversed) reverses the invoice, writes a credit note and ends the paid period, once", async () => {
        const { inv, ch } = await subscribePro()
        ch.status = "REVERSED"
        const h = tap.chargeHook(ch)
        const r = await handleTapWebhook(c(), h.headers, h.body, at(3))
        expect(r).toMatchObject({ received: true, result: "succeeded", invoice_id: inv.id })
        const [row] = await refundRows()
        expect(row).toMatchObject({ source: "chargeback", status: "succeeded", amount: inv.total, subscription_ended: true })
        expect((await creditNotes())[0]).toMatchObject({ total: `-${inv.total}`, credit_for_invoice_id: inv.id })
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe(inv.total)
        expect(await subscriptionView(c(), shop.tenant.id, at(3))).toMatchObject({ plan: { code: "start" }, status: "complimentary" })
        expect(await handleTapWebhook(c(), h.headers, h.body, at(3))).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(1)
        expect((await ledger()).filter((e: any) => e.kind === "refund")).toHaveLength(1)
        // No Tap refund call was made: the money was already taken back.
        expect(tap.calls.some((x) => x.path === "/v2/refunds" && x.method === "POST")).toBe(false)
        // An unknown status is NOT a reversal.
        const { ch: ch2 } = await subscribePro(await (async () => (await provisionTenant(c(), { handle: `ref-shop2-${Date.now()}`, name: "Second", currency_code: "bhd" } as any)))().then(async (t) => { await ensureAccount(c(), t.tenant.id); return t }), at(5))
        ch2.status = "DISPUTED"
        const h2 = tap.chargeHook(ch2)
        expect((await handleTapWebhook(c(), h2.headers, h2.body, at(6))).result).not.toBe("succeeded")
      })

      it("reports a fee refund only when Tap reports one", async () => {
        const { inv } = await subscribePro()
        tap.state.feeRefund = "0.150"
        const r = await refund(inv.id, { amount: "3.000" })
        expect(r.refund.provider_status).toBe("REFUNDED")
        const e = (await ledger()).find((x: any) => x.kind === "refund")
        expect(e).toMatchObject({ amount: "-3.000", fee_source: "provider", fee_rate: null, fee_amount: "-0.150", net_amount: "-2.850" })
        const paidEntry = (await ledger()).find((x: any) => x.kind === "invoice_paid")
        expect(paidEntry!.fee_source).toBe("estimated") // the original estimate is untouched
      })

      it("revenue nets the refund and reports it by provider; the live path and unsupported invoices are refused", async () => {
        const { inv } = await subscribePro()
        await refund(inv.id, { amount: "3.000" })
        const rev = await platformRevenue(c(), { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2027-12-31T00:00:00Z") })
        const row = rev.sandbox_test.find((x: any) => x.currency_code === "bhd")!
        expect(row.amount).toBe((Number(inv.total) - 3).toFixed(3))
        expect(rev.by_provider.sandbox_test.find((x: any) => x.provider === "tap")).toMatchObject({ currency_code: "bhd", entries: 2, amount: row.amount })
        // Live mode never reaches Tap.
        const before = tap.calls.length
        process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "b".repeat(24)
        try { await expect(refund(inv.id, { amount: "1.000" })).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } }) }
        finally { process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY }
        expect(tap.calls.length).toBe(before)
        // An invoice that was not paid through Tap cannot be refunded here.
        const other = (await invoices({ id: inv.id }))[0]
        await billing().updateBillingInvoices({ id: other.id, provider: "sandbox" })
        await expect(refund(inv.id, { amount: "1.000" })).rejects.toMatchObject({ details: { reason: "refund_not_supported" } })
      })

      it("an admin refund whose answer was lost is retried with the same idempotent reference and never creates a second Tap refund", async () => {
        const { inv } = await subscribePro()
        tap.state.loseRefundAnswer = true
        const key = "lost-answer-key"
        await expect(refund(inv.id, { amount: "3.000" }, key)).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
        expect(tap.refunds.size).toBe(1) // Tap created it, we never saw the answer
        const [pending] = await refundRows()
        expect(pending).toMatchObject({ status: "pending", provider_refund_id: null })
        const sent = tap.calls.find((x) => x.method === "POST" && x.path === "/v2/refunds")!
        expect(sent.body.reference).toEqual({ merchant: pending.id, idempotent: pending.id })
        const done = await refund(inv.id, { amount: "3.000" }, key)
        expect(done.refund).toMatchObject({ status: "succeeded", amount: "3.000" })
        expect(tap.refunds.size).toBe(1)
        expect(await creditNotes()).toHaveLength(1)
        expect(tap.calls.filter((x) => x.method === "POST" && x.path === "/v2/refunds")).toHaveLength(2) // two requests, one refund
      })

      it("a decline after a refund that actually succeeded does not mark the row failed; the verified webhook settles it once", async () => {
        const { inv } = await subscribePro()
        tap.state.loseRefundAnswer = true
        const key = "decline-after-success"
        await expect(refund(inv.id, { amount: "3.000" }, key)).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
        tap.state.replayDeclines = true // the retry is declined as "already refunded"
        const r = await refund(inv.id, { amount: "3.000" }, key)
        expect(r.refund.status).toBe("pending")
        expect(r.refund.failure_reason).toBe("possibly_already_refunded")
        const [row] = await refundRows()
        expect(row.status).toBe("pending")
        // Its amount stays held, so a second refund of the rest cannot exceed what is left.
        await expect(refund(inv.id, { amount: fmt(Number(inv.total) - 2) }, "another-key")).rejects.toMatchObject({ details: { reason: "refund_exceeds_paid" } })
        // The refund exists at Tap: its verified webhook (matched by reference.merchant) settles our row, once.
        const re = [...tap.refunds.values()][0]
        const w = tap.refundHook(re)
        expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "succeeded" })
        expect(await handleTapWebhook(c(), w.headers, w.body, at(1.1))).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(1)
        expect(await refundRows()).toHaveLength(1)
        // A decline that is not "already refunded" still fails the row.
        tap.state.replayDeclines = false
        setTapBillingTransport((async (q: any) => (q.method === "POST" && q.path === "/v2/refunds" ? { status: 400, ok: false, json: { errors: [{ description: "Amount is invalid" }] } } : tap.transport(q))) as any)
        await expect(refund(inv.id, { amount: "1.000" }, "plain-decline")).rejects.toMatchObject({ details: { reason: "tap_declined" } })
        expect((await refundRows()).find((x: any) => x.idempotency_key === "plain-decline")).toMatchObject({ status: "failed" })
      })

      it("a Tap outage keeps the refund pending and a retry with the same key finishes it", async () => {
        const { inv } = await subscribePro()
        tap.state.down = true
        await expect(refund(inv.id, { amount: "2.000" }, "outage-key-001")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
        expect(await creditNotes()).toHaveLength(0)
        tap.state.down = false
        const r = await refund(inv.id, { amount: "2.000" }, "outage-key-001")
        expect(r.refund.status).toBe("succeeded")
        expect(await refundRows()).toHaveLength(1)
        expect(await creditNotes()).toHaveLength(1)
      })

      it("refunds are platform-admin only over HTTP and need an Idempotency-Key; there is no merchant or AI capability", async () => {
        const { inv } = await subscribePro()
        // HTTP: platform admin only, Idempotency-Key required.
        const tn = tenants()
        const { result } = await createUsersWorkflow(c()).run({ input: { users: [{ email: `refund-admin-${Date.now()}@realco.bh` }] } as any })
        await tn.createPlatformAdmins({ user_id: result[0].id })
        const adminToken = (await issueSession(c(), result[0].id, "email")).access_token
        const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        const nonAdmin = (await issueSession(c(), (await createUsersWorkflow(c()).run({ input: { users: [{ email: `refund-owner-${Date.now()}@realco.bh` }] } as any })).result[0].id, "email")).access_token
        const body = { amount: "2.000", reason: "goodwill", end_subscription: false }
        expect((await api.post(`/sedra/app/admin/billing/invoices/${inv.id}/refund`, body, H(nonAdmin, { "idempotency-key": "http-key-0001" }))).status).toBe(403)
        const noKey = await api.post(`/sedra/app/admin/billing/invoices/${inv.id}/refund`, body, H(adminToken))
        expect(noKey.status).toBe(400)
        expect(noKey.data.error.details.reason).toBe("idempotency_key_required")
        const done = await api.post(`/sedra/app/admin/billing/invoices/${inv.id}/refund`, body, H(adminToken, { "idempotency-key": "http-key-0001" }))
        expect(done.status).toBe(200)
        expect(done.data).toMatchObject({ replayed: false, refund: { status: "succeeded", amount: "2.000" }, credit_note: { kind: "credit_note", total: "-2.000" } })
        const alias = await api.post(`/foulad/app/admin/billing/invoices/${inv.id}/refund`, body, H(adminToken, { "idempotency-key": "http-key-0001" }))
        expect(alias.data).toMatchObject({ replayed: true })
        expect(await creditNotes()).toHaveLength(1)
        const tooMuch = await api.post(`/sedra/app/admin/billing/invoices/${inv.id}/refund`, { ...body, amount: "999.000" }, H(adminToken, { "idempotency-key": "http-key-0002" }))
        expect(tooMuch.status).toBe(409)
        expect(tooMuch.data.error.details.reason).toBe("refund_exceeds_paid")
      })

      /* ---------------------------------------------------------------- provider pricing */

      it("publishes provider prices only while the provider is enabled, and records the provider and the price actually charged", async () => {
        const biz = c().resolve(BUSINESS_MODULE) as any
        const [pro] = await biz.listPlans({ code: "pro", status: "active" }, { take: 1, order: { version: "DESC" } })
        const apple = { currency_code: "bhd", monthly: "12.900", yearly: "129.000", product_ids: { monthly: "sedra.pro.monthly.x", yearly: "sedra.pro.yearly.x" } }
        await biz.updatePlans({ id: pro.id, offer: { ...(pro.offer ?? {}), provider_prices: { apple } } })
        const view = async () => (await run(owner(), "subscription.get", {})).data
        const proPrice = (pro.prices as any).bhd

        // Apple disabled (the default): not listed, no Apple price anywhere public, Tap shows the default price.
        let v = await view()
        expect(v.available_providers.map((p: any) => p.id)).toEqual(["tap", "sandbox", "manual"])
        expect(v.available_providers[0].prices.pro).toMatchObject({ currency_code: "bhd", monthly: String(proPrice.monthly) })
        let cat = await publicCatalogue(c(), "bhd")
        expect(JSON.stringify(cat)).not.toContain("sedra.pro.monthly.x")
        expect(cat.packages.find((p: any) => p.code === "pro")).not.toHaveProperty("provider_prices")

        process.env.SEDRA_BILLING_APPLE_ENABLED = "true"
        try {
          v = await view()
          expect(v.available_providers.map((p: any) => p.id)).toEqual(["tap", "apple", "sandbox", "manual"])
          expect(v.available_providers[1]).toMatchObject({ id: "apple", invoicing: "provider", live: false, prices: { pro: { monthly: "12.900", yearly: "129.000", product_ids: { monthly: "sedra.pro.monthly.x" } } } })
          expect(v.available_providers[1].prices).not.toHaveProperty("growth") // no Apple price configured for it
          expect(v.available_providers[0].prices.pro.monthly).toBe(String(proPrice.monthly)) // Tap keeps the default
          cat = await publicCatalogue(c(), "bhd")
          expect(cat.packages.find((p: any) => p.code === "pro")).toMatchObject({ prices: { monthly: String(proPrice.monthly) }, provider_prices: { apple: { monthly: "12.900" } } })
          expect(cat.packages.find((p: any) => p.code === "growth")).not.toHaveProperty("provider_prices")
        } finally { delete process.env.SEDRA_BILLING_APPLE_ENABLED }

        // The invoice records the provider and the price actually charged: Tap the default, Apple its own.
        const a = await ensureAccount(c(), shop.tenant.id)
        const plan = (await biz.listPlans({ id: pro.id }, { take: 1 }))[0]
        const t = await createInvoice(c(), shop.tenant.id, "2026-12", "it", { plan, cycle: "monthly", force: true, provider: "tap", period_key: "2026-12-tap" })
        const ap = await createInvoice(c(), shop.tenant.id, "2026-12", "it", { plan, cycle: "monthly", force: true, provider: "apple", period_key: "2026-12-apple" })
        expect(t.invoice).toMatchObject({ provider: "tap", subtotal: Number(proPrice.monthly).toFixed(3) })
        expect(ap.invoice).toMatchObject({ provider: "apple", subtotal: "12.900" })
        expect((ap.invoice.lines as any)[0]).toMatchObject({ unit_amount: "12.900", price_provider: "apple" })
        expect(a.currency_code).toBe("bhd")
      })

      /* ---------------------------------------------------------------- QA time control */

      /* ---------------------------------------------------------------- stray charges (Guardian gate) */

      const strayAlerts = (key: string) => (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ idempotency_key: key }, { take: 5 })

      it("a redelivered webhook for a stray charge never repeats the refund, and Tap saying 'already refunded' is a success, not refund_failed", async () => {
        const first = await subscribePro()
        const dup: any = { ...first.ch, id: "chg_dupx", reference: { ...first.ch.reference, idempotent: "dupx" } }
        tap.charges.set(dup.id, dup)
        const w = tap.chargeHook(dup)
        expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "duplicate_payment", refund: "issued" })
        const posts = () => tap.calls.filter((x) => x.method === "POST" && x.path === "/v2/refunds").length
        expect(posts()).toBe(1)
        expect(await strayAlerts("sub-charge-refunded:chg_dupx")).toHaveLength(1)
        // Redelivery: the recorded refund is success without asking Tap again.
        expect(await handleTapWebhook(c(), w.headers, w.body, at(1.1))).toMatchObject({ result: "duplicate_payment", refund: "issued" })
        expect(posts()).toBe(1)
        // Tap answers "already refunded" (a refund made before our marker existed): still success, no refund_failed alert.
        const dup2: any = { ...first.ch, id: "chg_dupy", reference: { ...first.ch.reference, idempotent: "dupy" } }
        tap.charges.set(dup2.id, dup2)
        tap.state.alreadyRefunded = true
        const w2 = tap.chargeHook(dup2)
        expect(await handleTapWebhook(c(), w2.headers, w2.body, at(1.2))).toMatchObject({ result: "duplicate_payment", refund: "issued" })
        expect(await strayAlerts("sub-charge-refund-failed:chg_dupy")).toHaveLength(0)
        expect(await strayAlerts("sub-charge-refunded:chg_dupy")).toHaveLength(1)
        // Any other Tap refusal is still a failure with its alert.
        tap.state.alreadyRefunded = false
        tap.state.down = true
        const dup3: any = { ...first.ch, id: "chg_dupz", reference: { ...first.ch.reference, idempotent: "dupz" } }
        tap.charges.set(dup3.id, dup3)
        const w3 = tap.chargeHook(dup3)
        tap.state.down = false
        tap.calls.length = 0
        const orig = tap.transport
        setTapBillingTransport((async (r: any) => (r.method === "POST" && r.path === "/v2/refunds" ? { status: 500, ok: false, json: { errors: [{ description: "server error" }] } } : orig(r))) as any)
        expect(await handleTapWebhook(c(), w3.headers, w3.body, at(1.3))).toMatchObject({ result: "duplicate_payment", refund: "failed" })
        expect(await strayAlerts("sub-charge-refund-failed:chg_dupz")).toHaveLength(1)
      })

      it("a charge that stays pending past the grace and is captured after the business fell to Start ends in a refund, never money held against Start", async () => {
        const { inv } = await subscribePro()
        // The upgrade's saved-method charge stays pending at Tap.
        tap.state.mitStatus = "PENDING"
        const up = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "late-up", now: at(2) })
        expect(up.change.action).toBe("payment_pending")
        const [pro] = await invoices({ kind: "proration" })
        expect(pro.status).toBe("open")
        const pending = [...tap.charges.values()].find((x) => x.id === pro.provider_charge_id)
        // Meanwhile the paid period ends (a full refund of the latest paid period): the business is on Start.
        await refund(inv.id, {}, "late-end", at(3))
        expect((await subscriptionView(c(), shop.tenant.id, at(3))).plan.code).toBe("start")
        // Tap finally captures the pending upgrade charge.
        pending.status = "CAPTURED"
        const before = tap.refunds.size
        const w = tap.chargeHook(pending)
        const r = await handleTapWebhook(c(), w.headers, w.body, at(40))
        expect(r).toMatchObject({ result: "paid", reason: "plan_not_applied", refund: "issued" })
        expect(tap.refunds.size).toBe(before + 1)
        expect([...tap.refunds.values()].pop()).toMatchObject({ charge_id: pending.id })
        expect((await subscriptionView(c(), shop.tenant.id, at(40))).plan.code).toBe("start")
        expect((await invoices({ kind: "proration" }))[0]).toMatchObject({ refunded_total: pro.total })
        // The books are reversed too, once: a credit note, a negative ledger entry and a refund row keyed by the charge.
        const notes = await creditNotes()
        expect(notes).toHaveLength(2) // the earlier full admin refund of the initial invoice and this stray one
        const note = notes.find((x: any) => x.credit_for_invoice_id === pro.id)
        expect(note).toMatchObject({ total: `-${pro.total}`, status: "paid", kind: "credit_note" })
        const back = (await ledger()).filter((x: any) => x.invoice_id === pro.id && x.kind === "refund")
        expect(back).toHaveLength(1)
        expect(back[0].amount).toBe(`-${pro.total}`)
        expect((await refundRows()).filter((x: any) => x.idempotency_key === `stray:${pending.id}`)).toHaveLength(1)
        // Tap's own refund notification for it is a replay, not a second booking.
        const strayRefund = [...tap.refunds.values()].pop()
        const rh = tap.refundHook(strayRefund)
        expect(await handleTapWebhook(c(), rh.headers, rh.body, at(42))).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(2)
        expect((await subscriptionView(c(), shop.tenant.id, at(42))).plan.code).toBe("start")
        expect(await strayAlerts(`sub-charge-alert:${pending.id}`)).toHaveLength(1)
        // A redelivery is a replay: no second refund and no second booking.
        await handleTapWebhook(c(), w.headers, w.body, at(41))
        expect(tap.refunds.size).toBe(before + 1)
        expect(await creditNotes()).toHaveLength(2)
        expect((await ledger()).filter((x: any) => x.invoice_id === pro.id && x.kind === "refund")).toHaveLength(1)
      })

      it("the admin void re-reads the charge: a pending or captured payment cannot be voided, an invoice without a charge can", async () => {
        const { inv } = await subscribePro()
        tap.state.mitStatus = "PENDING"
        await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "void-up", now: at(2) })
        const [pro] = await invoices({ kind: "proration" })
        await expect(voidInvoice(c(), pro.id)).rejects.toMatchObject({ details: { reason: "payment_in_progress" } })
        expect((await invoices({ kind: "proration" }))[0].status).toBe("open")
        tap.charges.get(pro.provider_charge_id).status = "CAPTURED"
        await expect(voidInvoice(c(), pro.id)).rejects.toMatchObject({ details: { reason: "invoice_settled" } })
        expect((await invoices({ kind: "proration" }))[0].status).toBe("paid")
        await expect(voidInvoice(c(), inv.id)).rejects.toMatchObject({ details: { reason: "invalid_state" } })
      })

      describe("QA advance", () => {
        let qa: any
        const qaOwner = () => ({ type: "user" as const, id: "user_it_qa_owner", scopes: "*" as const, platformAdmin: false, qaSession: true, memberships: { [qa.tenant.id]: "owner" as const } })
        const adminActor = () => ({ type: "user" as const, id: "user_it_admin", scopes: "*" as const, platformAdmin: false, platformRole: true, context: "merchant" as const, memberships: {} })
        const tenantOf = async (t: any) => (await tenants().listTenants({ id: t.tenant.id }, { take: 1 }))[0]
        const code = (p: Promise<any>) => p.then(() => "allowed", (e: any) => `${e.code}:${e.details?.reason}`)

        beforeEach(async () => {
          qa = await provisionTenant(c(), { handle: `qa-shop`, name: "QA Shop", currency_code: "bhd" } as any)
          await tenants().updateTenants({ id: qa.tenant.id, settings: { ...(qa.tenant.settings ?? {}), test_business: true } })
          await ensureAccount(c(), qa.tenant.id)
        })

        it("renews one QA business at the supplied time and touches no other business", async () => {
          const { inv } = await subscribePro(qa, T0)
          const other = await provisionTenant(c(), { handle: `ref-other-${Date.now()}`, name: "Other", currency_code: "bhd" } as any)
          await ensureAccount(c(), other.tenant.id)
          await subscribePro(other, T0)
          const periodEnd = new Date((await subscriptionView(c(), qa.tenant.id, T0)).current_period_end!)

          const out = await qaAdvanceBusiness(c(), qaOwner(), await tenantOf(qa), at(0, periodEnd))
          expect(out).toMatchObject({ tenant_id: qa.tenant.id, managed: true, charged: true })
          const renewal = await invoices({ kind: "renewal" }, qa)
          expect(renewal).toHaveLength(1)
          expect(renewal[0]).toMatchObject({ status: "paid", payment_method: "tap", provider: "tap" })
          expect(tap.charges.get(renewal[0].payment_reference).customer_initiated).toBe(false)
          // The same call again charges nothing more.
          const again = await qaAdvanceBusiness(c(), qaOwner(), await tenantOf(qa), at(0, periodEnd))
          expect(again.charged).toBe(false)
          expect(await invoices({ kind: "renewal" }, qa)).toHaveLength(1)
          // The other business, also due, was not touched.
          expect(await invoices({ kind: "renewal" }, other)).toHaveLength(0)
          expect(inv.id).toBeTruthy()
          // A platform admin may do it as well.
          const later = at(31, periodEnd)
          expect((await qaAdvanceBusiness(c(), adminActor(), await tenantOf(qa), later)).charged).toBe(true)
        })

        it("is refused with qa_only for real businesses, other callers and non-sandbox accounts", async () => {
          const real = shop // an ordinary business
          await tenants().updateTenants({ id: qa.tenant.id, settings: { ...(qa.tenant.settings ?? {}), test_business: true } })
          // Owner in a QA session of a REAL business (not a QA business): refused.
          const realOwnerQa = { ...qaOwner(), memberships: { [real.tenant.id]: "owner" as const } }
          expect(await code(qaAdvanceBusiness(c(), realOwnerQa, await tenantOf(real), T0))).toBe("forbidden:qa_only")
          // A platform admin on a real business: refused.
          expect(await code(qaAdvanceBusiness(c(), adminActor(), await tenantOf(real), T0))).toBe("forbidden:qa_only")
          // A merely flagged real business and a qa- looking handle without the flag are refused too.
          const flagged = await provisionTenant(c(), { handle: `flagged-real-${Date.now()}`, name: "Flagged", currency_code: "bhd" } as any)
          await tenants().updateTenants({ id: flagged.tenant.id, settings: { ...(flagged.tenant.settings ?? {}), test_business: true } })
          expect(await code(qaAdvanceBusiness(c(), adminActor(), await tenantOf(flagged), T0))).toBe("forbidden:qa_only")
          const lookalike = await provisionTenant(c(), { handle: `qa-lookalike-${Date.now()}`, name: "Lookalike", currency_code: "bhd" } as any)
          expect(await code(qaAdvanceBusiness(c(), adminActor(), await tenantOf(lookalike), T0))).toBe("forbidden:qa_only")
          // Wrong caller on the QA business: an owner outside a QA session, a QA-session manager, someone else.
          expect(await code(qaAdvanceBusiness(c(), { ...qaOwner(), qaSession: false }, await tenantOf(qa), T0))).toBe("forbidden:qa_only")
          expect(await code(qaAdvanceBusiness(c(), { ...qaOwner(), memberships: { [qa.tenant.id]: "manager" as const } }, await tenantOf(qa), T0))).toBe("forbidden:qa_only")
          expect(await code(qaAdvanceBusiness(c(), { ...qaOwner(), id: "x", memberships: {} }, await tenantOf(qa), T0))).toBe("forbidden:qa_only")
          expect(await code(qaAdvanceBusiness(c(), qaOwner(), null, T0))).toBe("forbidden:qa_only")
          // A QA business whose account is not in sandbox mode.
          const a = (await billing().listBillingAccounts({ tenant_id: qa.tenant.id }, { take: 1 }))[0]
          await billing().updateBillingAccounts({ id: a.id, mode: "live" })
          expect(await code(qaAdvanceBusiness(c(), qaOwner(), await tenantOf(qa), T0))).toBe("forbidden:qa_only")
          await billing().updateBillingAccounts({ id: a.id, mode: "sandbox" })
          expect(await code(qaAdvanceBusiness(c(), qaOwner(), await tenantOf(qa), T0))).toBe("allowed")
        })

        it("over HTTP: a QA-session owner is allowed, a real owner and an anonymous caller are not, the Sedra and Foulad paths agree", async () => {
          const H = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true })
          const tn = tenants()
          const qaUser = (await createUsersWorkflow(c()).run({ input: { users: [{ email: `qa-owner-${Date.now()}@realco-partner.bh` }] } as any })).result[0].id
          await tn.createTenantMembers({ tenant_id: qa.tenant.id, actor_type: "user", actor_id: qaUser, role: "owner" })
          const qaToken = (await issueSession(c(), qaUser, QA_SESSION_PROVIDER)).access_token
          const realUser = (await createUsersWorkflow(c()).run({ input: { users: [{ email: `real-owner-${Date.now()}@realco.bh` }] } as any })).result[0].id
          await tn.createTenantMembers({ tenant_id: shop.tenant.id, actor_type: "user", actor_id: realUser, role: "owner" })
          const realToken = (await issueSession(c(), realUser, "email")).access_token
          const body = { now: T0.toISOString() }
          const ok = await api.post(`/sedra/app/businesses/${qa.tenant.handle}/subscription/qa/advance`, body, H(qaToken))
          expect(ok.status).toBe(200)
          expect(ok.data).toMatchObject({ tenant_id: qa.tenant.id, now: T0.toISOString() })
          expect((await api.post(`/foulad/app/businesses/${qa.tenant.handle}/subscription/qa/advance`, body, H(qaToken))).status).toBe(200)
          const denied = await api.post(`/sedra/app/businesses/${shop.tenant.handle}/subscription/qa/advance`, body, H(realToken))
          expect(denied.status).toBe(403)
          expect(denied.data.error.details.reason).toBe("qa_only")
          const onQa = await api.post(`/sedra/app/businesses/${qa.tenant.handle}/subscription/qa/advance`, body, H(realToken))
          expect(onQa.status).toBe(403)
          expect((await api.post(`/sedra/app/businesses/${qa.tenant.handle}/subscription/qa/advance`, body, H())).status).toBe(401)
          expect((await api.post(`/sedra/app/businesses/${qa.tenant.handle}/subscription/qa/advance`, { now: "yesterday" }, H(qaToken))).status).toBe(400)
        })
      })
    })
  },
})
