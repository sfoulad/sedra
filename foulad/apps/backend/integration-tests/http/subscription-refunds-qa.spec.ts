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
import { advanceSubscriptions, changeSubscription, subscriptionView } from "../../src/lib/foulad/subscriptions/service"
import { handleTapWebhook, reconcileHostedCharges } from "../../src/lib/foulad/subscriptions/tap-flow"
import { closeRefund, listRefunds, reconcilePendingRefunds, recordChargeback, requestRefund } from "../../src/lib/foulad/subscriptions/refunds"
import { platformOverview, subscriptionsReport } from "../../src/lib/foulad/reporting"
import { qaAdvanceBusiness, qaIdempotencyProbe } from "../../src/lib/foulad/subscriptions/qa-advance"
import { setTapBillingTransport, TapTransportError } from "../../src/lib/foulad/subscriptions/tap-billing"
import { tapHashString } from "../../src/lib/foulad/gateways/tap"

jest.setTimeout(240 * 1000)

const KEY = "sk_test_" + "a".repeat(24)
const DAY = 86_400_000
const T0 = new Date("2026-12-10T09:00:00Z")
const fmt = (n: number) => n.toFixed(3)
const at = (days: number, from = T0) => new Date(from.getTime() + days * DAY)
// Upper bound of the report windows. Payments and refunds are stamped with the real clock, so a bound near "now" (it was 2027-12-31) goes red on that date.
const REPORT_TO = new Date("2099-12-31T00:00:00Z")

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
  const state = { refundStatus: "REFUNDED", feeRefund: null as string | null, down: false, mitStatus: "CAPTURED", alreadyRefunded: false, loseRefundAnswer: false, replayDeclines: false, declineRefunds: false, ignoreIdempotent: false }
  const transport = async (r: { method: string; path: string; body?: any; secret_key: string }) => {
    calls.push({ method: r.method, path: r.path, body: r.body })
    if (state.down) throw new TapTransportError("down")
    if (r.method === "POST" && r.path === "/v2/tokens") return { status: 200, ok: true, json: { id: `tok_${++seq}` } }
    if (r.method === "POST" && r.path === "/v2/charges") {
      const b = r.body
      const prior = byIdem.get(b.reference.idempotent)
      if (prior && !state.ignoreIdempotent) return { status: 200, ok: true, json: charges.get(prior) }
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
      if (state.declineRefunds) return { status: 400, ok: false, json: { errors: [{ description: "Refund is not allowed right now" }] } }
      if (state.alreadyRefunded) return { status: 400, ok: false, json: { errors: [{ description: "Charge is already refunded" }] } }
      const idem = b.reference?.idempotent
      if (idem && refundByIdem.has(idem) && !state.ignoreIdempotent) {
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
      const refund = (invoiceId: string, body: { amount?: string; reason?: string; end_subscription?: boolean; charge_id?: string }, key = `refund-key-${++n}-${Date.now()}`, now = at(1)) =>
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
        expect(tap.calls.find((x) => x.path === "/v2/refunds" && x.method === "POST")!.body).toMatchObject({ charge_id: ch.id, amount: 3, currency: "BHD", reason: "requested_by_customer", metadata: { sedra_reason: "customer asked" } })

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

      it("a chargeback is recorded by a platform admin from Tap's dispute report (Tap has no dispute status or webhook): reverses once, credit note, period ends", async () => {
        const { inv, ch } = await subscribePro()
        // Tap documents no REVERSED or DISPUTED charge status: such a status on a webhook is never a chargeback and books nothing.
        for (const st of ["REVERSED", "DISPUTED"]) {
          ch.status = st
          const h = tap.chargeHook(ch)
          expect((await handleTapWebhook(c(), h.headers, h.body, at(2))).result).not.toBe("succeeded")
        }
        expect(await refundRows()).toHaveLength(0)
        // A paid charge that now reads as VOID (documented) is flagged for review, never booked.
        ch.status = "VOID"
        const hv = tap.chargeHook(ch)
        expect(await handleTapWebhook(c(), hv.headers, hv.body, at(2))).toMatchObject({ result: "needs_review", reason: "paid_charge_not_captured" })
        expect(await strayAlerts(`sub-charge-status-changed:${ch.id}:VOID`)).toHaveLength(1)
        expect(await creditNotes()).toHaveLength(0)
        ch.status = "CAPTURED"

        const r = await recordChargeback(c(), ch.id, "lost", { actor: "user:admin_it", now: at(3) })
        expect(r).toMatchObject({ result: "succeeded", invoice_id: inv.id })
        const [row] = await refundRows()
        expect(row).toMatchObject({ source: "chargeback", status: "succeeded", amount: inv.total, subscription_ended: true, provider_status: "CHARGEBACK" })
        expect((await creditNotes())[0]).toMatchObject({ total: `-${inv.total}`, credit_for_invoice_id: inv.id })
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe(inv.total)
        expect(await subscriptionView(c(), shop.tenant.id, at(3))).toMatchObject({ plan: { code: "start" }, status: "complimentary" })
        expect(await recordChargeback(c(), ch.id, "lost", { actor: "user:admin_it", now: at(3) })).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(1)
        expect((await ledger()).filter((e: any) => e.kind === "refund")).toHaveLength(1)
        // No Tap refund call was made: the money was already taken back.
        expect(tap.calls.some((x) => x.path === "/v2/refunds" && x.method === "POST")).toBe(false)
        await expect(recordChargeback(c(), "chg_unknown", "lost", { actor: "u" })).rejects.toMatchObject({ details: { reason: "charge_not_found" } })
      })

      it("a chargeback after a partial refund reverses only what is left, and a released dispute (won) returns the funds once", async () => {
        const { inv, ch } = await subscribePro()
        await refund(inv.id, { amount: "1.000" })
        const left = fmt(Number(inv.total) - 1)
        await expect(recordChargeback(c(), ch.id, "won", { actor: "u" })).rejects.toMatchObject({ details: { reason: "chargeback_not_recorded" } })
        await recordChargeback(c(), ch.id, "lost", { actor: "user:admin_it", now: at(3) })
        const notes = await creditNotes()
        expect(notes.map((n: any) => n.total).sort()).toEqual([`-1.000`, `-${left}`].sort())
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe(inv.total)
        // Won: the chargeback's credit note is voided, the amount comes back as one ledger adjustment, only the 1.000 refund still counts.
        const won = await recordChargeback(c(), ch.id, "won", { actor: "user:admin_it", now: at(10) })
        expect(won).toMatchObject({ result: "released", replayed: false })
        expect(await recordChargeback(c(), ch.id, "won", { actor: "user:admin_it", now: at(10) })).toMatchObject({ result: "released", replayed: true })
        const back = (await ledger()).filter((e: any) => e.kind === "adjustment")
        expect(back).toHaveLength(1)
        expect(back[0]).toMatchObject({ amount: left, reference: `dispute_release:${ch.id}`, currency_code: "bhd" })
        expect((await creditNotes()).filter((n: any) => n.status === "void")).toHaveLength(1)
        expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("1.000")
        // Net on the ledger: paid - 1.000 refund - chargeback + release = total - 1.000.
        const net = (await ledger()).filter((e: any) => e.invoice_id === inv.id).reduce((a: number, e: any) => a + Number(e.amount), 0)
        expect(net).toBeCloseTo(Number(inv.total) - 1, 6)
        // The released amount can be refunded again by an admin.
        expect((await refund(inv.id, { amount: "2.000" })).refund.status).toBe("succeeded")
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
        const rev = await platformRevenue(c(), { from: new Date("2026-01-01T00:00:00Z"), to: REPORT_TO })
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

      it("the refund review list, the close action and the chargeback record are platform-admin only over HTTP, audited and idempotent", async () => {
        const { inv, ch } = await subscribePro()
        const tn = tenants()
        const adminId = (await createUsersWorkflow(c()).run({ input: { users: [{ email: `review-admin-${Date.now()}@realco.bh` }] } as any })).result[0].id
        await tn.createPlatformAdmins({ user_id: adminId })
        const adminToken = (await issueSession(c(), adminId, "email")).access_token
        const nonAdmin = (await issueSession(c(), (await createUsersWorkflow(c()).run({ input: { users: [{ email: `review-owner-${Date.now()}@realco.bh` }] } as any })).result[0].id, "email")).access_token
        const H = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true })
        tap.state.alreadyRefunded = true
        await refund(inv.id, { amount: "3.000" }, "http-stuck-0001")
        const [row] = await refundRows()
        expect((await api.get(`/sedra/app/admin/billing/refunds?needs_review=true`, H())).status).toBe(401)
        expect((await api.get(`/sedra/app/admin/billing/refunds?needs_review=true`, H(nonAdmin))).status).toBe(403)
        const list = await api.get(`/sedra/app/admin/billing/refunds?needs_review=true&tenant_id=${shop.tenant.id}`, H(adminToken))
        expect(list.status).toBe(200)
        expect(list.data.refunds).toEqual([expect.objectContaining({ id: row.id, needs_review: true, failure_reason: "possibly_already_refunded" })])
        const body = { outcome: "succeeded", note: "seen in Tap portal" }
        expect((await api.post(`/sedra/app/admin/billing/refunds/${row.id}/close`, body, H(nonAdmin))).status).toBe(403)
        expect((await api.post(`/sedra/app/admin/billing/refunds/${row.id}/close`, { outcome: "maybe", note: "xx yy" }, H(adminToken))).status).toBe(400)
        const closed = await api.post(`/sedra/app/admin/billing/refunds/${row.id}/close`, body, H(adminToken))
        expect(closed.status).toBe(200)
        expect(closed.data).toMatchObject({ closed: true, refund: { status: "succeeded" }, credit_note: { total: "-3.000" } })
        expect(await api.post(`/foulad/app/admin/billing/refunds/${row.id}/close`, body, H(adminToken))).toMatchObject({ data: { closed: false, replayed: true } })
        expect(await creditNotes()).toHaveLength(1)
        const audits = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "admin.billing.refund.close" }, { take: 10 })
        expect(audits.length).toBeGreaterThanOrEqual(1)
        // Chargeback record.
        expect((await api.post(`/sedra/app/admin/billing/chargebacks`, { charge_id: ch.id, outcome: "lost" }, H(nonAdmin))).status).toBe(403)
        expect((await api.post(`/sedra/app/admin/billing/chargebacks`, { charge_id: "bad id", outcome: "lost" }, H(adminToken))).status).toBe(400)
        const cb = await api.post(`/sedra/app/admin/billing/chargebacks`, { charge_id: ch.id, outcome: "lost" }, H(adminToken))
        expect(cb.status).toBe(200)
        expect(cb.data).toMatchObject({ result: "succeeded", invoice_id: inv.id })
        expect((await api.post(`/foulad/app/admin/billing/chargebacks`, { charge_id: ch.id, outcome: "lost" }, H(adminToken))).data).toMatchObject({ result: "replayed" })
        expect(await creditNotes()).toHaveLength(2)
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

      describe("timeouts, concurrency and the sweep", () => {
        const posts = () => tap.calls.filter((x) => x.method === "POST" && x.path === "/v2/refunds")
        const ledgerRefunds = async () => (await ledger()).filter((e: any) => e.kind === "refund")

        it("a lost answer (timeout after Tap created the refund) leaves the row pending with its amount held; the retry reuses the same idempotent reference and Tap returns the original", async () => {
          const { inv } = await subscribePro()
          tap.state.loseRefundAnswer = true
          await expect(refund(inv.id, { amount: "3.000" }, "timeout-key-0001")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
          const [row] = await refundRows()
          expect(row).toMatchObject({ status: "pending", provider_refund_id: null, amount: "3.000", credit_note_id: null })
          expect(await creditNotes()).toHaveLength(0)
          // The amount stays held: only what is left can be asked for.
          await expect(refund(inv.id, { amount: fmt(Number(inv.total) - 2) })).rejects.toMatchObject({ details: { reason: "refund_exceeds_paid", refundable: fmt(Number(inv.total) - 3) } })
          const done = await refund(inv.id, { amount: "3.000" }, "timeout-key-0001")
          expect(done.refund).toMatchObject({ status: "succeeded", amount: "3.000" })
          expect(posts()).toHaveLength(2)
          expect(posts()[0].body.reference.idempotent).toBe(row.id)
          expect(posts()[1].body.reference.idempotent).toBe(row.id)
          expect(tap.refunds.size).toBe(1)
          expect(await creditNotes()).toHaveLength(1)
          expect(await ledgerRefunds()).toHaveLength(1)
        })

        it("a request that never reached Tap (timeout before it was created) creates exactly one refund on the retry", async () => {
          const { inv } = await subscribePro()
          const orig = tap.transport
          let first = true
          setTapBillingTransport((async (q: any) => { if (first && q.method === "POST" && q.path === "/v2/refunds") { first = false; throw new TapTransportError("The operation was aborted due to timeout") } return orig(q) }) as any)
          await expect(refund(inv.id, { amount: "2.000" }, "never-arrived-key")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
          expect(tap.refunds.size).toBe(0)
          expect((await refundRows())[0]).toMatchObject({ status: "pending", amount: "2.000" })
          expect((await refund(inv.id, { amount: "2.000" }, "never-arrived-key")).refund.status).toBe("succeeded")
          expect(tap.refunds.size).toBe(1)
          expect(await creditNotes()).toHaveLength(1)
        })

        it("a concurrent retry, the verified webhook, a redelivery and the sweep settle one refund exactly once", async () => {
          const { inv } = await subscribePro()
          tap.state.loseRefundAnswer = true
          await expect(refund(inv.id, { amount: "3.000" }, "race-key-0001")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
          const w = tap.refundHook([...tap.refunds.values()][0])
          const out = await Promise.all([
            refund(inv.id, { amount: "3.000" }, "race-key-0001"),
            handleTapWebhook(c(), w.headers, w.body, at(1)),
            reconcilePendingRefunds(c(), at(1)),
            handleTapWebhook(c(), w.headers, w.body, at(1)),
            refund(inv.id, { amount: "3.000" }, "race-key-0001"),
          ])
          expect(out[0].refund.status).toBe("succeeded")
          expect(tap.refunds.size).toBe(1)
          expect(await refundRows()).toHaveLength(1)
          expect(await creditNotes()).toHaveLength(1)
          expect(await ledgerRefunds()).toHaveLength(1)
          expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("3.000")
          // Everything after that is a replay.
          expect(await handleTapWebhook(c(), w.headers, w.body, at(2))).toMatchObject({ result: "replayed" })
          expect(await reconcilePendingRefunds(c(), at(2))).toMatchObject({ checked: 0 })
          expect(await creditNotes()).toHaveLength(1)
        })

        it("the daily sweep alone finishes a refund whose answer was lost, and one Tap keeps PENDING until it is done", async () => {
          const { inv } = await subscribePro()
          tap.state.loseRefundAnswer = true
          tap.state.refundStatus = "PENDING"
          await expect(refund(inv.id, { amount: "2.000" }, "sweep-key-0001")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
          tap.state.down = true
          expect(await reconcilePendingRefunds(c(), at(1))).toMatchObject({ checked: 1, settled: 0, unavailable: 1 })
          tap.state.down = false
          expect(await reconcilePendingRefunds(c(), at(1))).toMatchObject({ checked: 1, settled: 0, pending: 1 })
          expect(await creditNotes()).toHaveLength(0)
          ;[...tap.refunds.values()][0].status = "REFUNDED"
          expect(await reconcilePendingRefunds(c(), at(2))).toMatchObject({ checked: 1, settled: 1 })
          expect(await reconcilePendingRefunds(c(), at(2))).toMatchObject({ checked: 0 })
          expect(tap.refunds.size).toBe(1)
          expect(await creditNotes()).toHaveLength(1)
          expect(await ledgerRefunds()).toHaveLength(1)
          // The daily job runs the sweep too.
          expect((await advanceSubscriptions(c(), at(2))).refunds).toMatchObject({ checked: 0 })
        })

        it("a refund stuck as possibly_already_refunded is listed for review and a platform admin closes it (succeeded posts the books once; failed frees the amount)", async () => {
          const { inv } = await subscribePro()
          tap.state.alreadyRefunded = true
          const r = await refund(inv.id, { amount: "3.000" }, "stuck-key-0001")
          // Tap declines "already refunded" with no refund id on our side: the row stays pending, never failed.
          expect(r.refund).toMatchObject({ status: "pending", failure_reason: "possibly_already_refunded" })
          const [row] = await refundRows()
          expect(row).toMatchObject({ status: "pending", failure_reason: "possibly_already_refunded" }) // a decline of this kind keeps the row held
          const review = await listRefunds(c(), { needs_review: true, limit: 50 })
          expect(review.filter((x: any) => x.tenant_id === shop.tenant.id)).toEqual([expect.objectContaining({ id: row.id, needs_review: true, failure_reason: "possibly_already_refunded" })])
          expect(await listRefunds(c(), { status: "succeeded", tenant_id: shop.tenant.id, limit: 50 })).toHaveLength(0)
          // The sweep keeps trying and leaves it pending (still declined).
          expect(await reconcilePendingRefunds(c(), at(1))).toMatchObject({ checked: 1, settled: 0, pending: 1 })
          // Close it as succeeded after checking Tap's portal: books once, through the settle path.
          const done = await closeRefund(c(), row.id, { outcome: "succeeded", note: "seen in Tap portal" }, { actor: "user:admin_it", now: at(2) })
          expect(done).toMatchObject({ closed: true, replayed: false, refund: { status: "succeeded", credit_note_id: expect.any(String) } })
          expect(await creditNotes()).toHaveLength(1)
          expect(await ledgerRefunds()).toHaveLength(1)
          expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("3.000")
          expect(await closeRefund(c(), row.id, { outcome: "succeeded", note: "seen in Tap portal" }, { actor: "user:admin_it" })).toMatchObject({ closed: false, replayed: true })
          await expect(closeRefund(c(), row.id, { outcome: "failed", note: "changed my mind" }, { actor: "u" })).rejects.toMatchObject({ details: { reason: "refund_not_pending" } })
          expect(await creditNotes()).toHaveLength(1)
          // A refund that is not flagged cannot be closed by hand; one that is can be failed, which frees its amount.
          tap.state.alreadyRefunded = false
          tap.state.refundStatus = "PENDING"
          const plain = await refund(inv.id, { amount: "1.000" }, "plain-pending-1")
          await expect(closeRefund(c(), plain.refund.id, { outcome: "failed", note: "no reason given" }, { actor: "u" })).rejects.toMatchObject({ details: { reason: "refund_not_in_review" } })
          tap.state.alreadyRefunded = true
          await refund(inv.id, { amount: "1.500" }, "stuck-key-0002").catch(() => null)
          const stuck = (await refundRows()).find((x: any) => x.idempotency_key === "stuck-key-0002")
          expect(await closeRefund(c(), stuck.id, { outcome: "failed", note: "not in Tap portal" }, { actor: "user:admin_it" })).toMatchObject({ refund: { status: "failed", failure_reason: "manual_close: not in Tap portal" } })
          expect(await creditNotes()).toHaveLength(1)
          await expect(closeRefund(c(), "bref_missing", { outcome: "failed", note: "abc" }, { actor: "u" })).rejects.toMatchObject({ details: { reason: "refund_not_found" } })
        })
      })

      describe("books of every automatic refund path", () => {
        const refundLedger = async (invId: string) => (await ledger()).filter((e: any) => e.kind === "refund" && e.invoice_id === invId)
        const noteOf = async (invId: string) => (await creditNotes()).filter((n: any) => n.credit_for_invoice_id === invId && n.status !== "void")
        /** Exactly one credit note and one reversing ledger entry, the same negative BHD amount (3 decimals), both on the invoice. */
        const expectOneBook = async (invId: string, amount: string) => {
          const notes = await noteOf(invId), rev = await refundLedger(invId)
          expect(notes).toHaveLength(1)
          expect(rev).toHaveLength(1)
          expect(notes[0]).toMatchObject({ total: `-${amount}`, currency_code: "bhd", credit_for_invoice_id: invId, kind: "credit_note", status: "paid" })
          expect(rev[0]).toMatchObject({ amount: `-${amount}`, currency_code: "bhd", invoice_id: invId })
          expect(notes[0].total).toMatch(/^-\d+\.\d{3}$/)
          expect(Number(notes[0].subtotal) + Number(notes[0].tax)).toBeCloseTo(-Number(amount), 6)
        }

        it("admin partial, admin rest, a Tap portal refund and a chargeback each book one credit note and one ledger reversal", async () => {
          const { inv, ch } = await subscribePro()
          await refund(inv.id, { amount: "1.250" })
          expect((await noteOf(inv.id))).toHaveLength(1)
          const portal = tap.portalRefund(ch.id, 0.5)
          const w = tap.refundHook(portal)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "succeeded" })
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "replayed" })
          const notes = await noteOf(inv.id), rev = await refundLedger(inv.id)
          expect(notes.map((n: any) => n.total).sort()).toEqual(["-0.500", "-1.250"])
          expect(rev.map((e: any) => e.amount).sort()).toEqual(["-0.500", "-1.250"])
          await recordChargeback(c(), ch.id, "lost", { actor: "user:admin_it", now: at(3) })
          const rest = fmt(Number(inv.total) - 1.75)
          expect((await noteOf(inv.id)).map((n: any) => n.total)).toContain(`-${rest}`)
          expect((await refundLedger(inv.id)).map((e: any) => e.amount)).toContain(`-${rest}`)
          expect((await noteOf(inv.id))).toHaveLength(3)
          expect((await refundLedger(inv.id))).toHaveLength(3)
          expect((await invoices({ id: inv.id }))[0].refunded_total).toBe(inv.total)
          // Nets to zero on the ledger: paid, then everything given back.
          expect((await ledger()).filter((e: any) => e.invoice_id === inv.id).reduce((a: number, e: any) => a + Number(e.amount), 0)).toBeCloseTo(0, 6)
        })

        it("a refund of the first invoice after a later renewal books against the first invoice and does not end the renewed period", async () => {
          const { inv } = await subscribePro()
          const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
          const adv = await advanceSubscriptions(c(), end)
          expect(adv.charged).toBe(1)
          const [renewal] = await invoices({ kind: "renewal" })
          expect(renewal.status).toBe("paid")
          const r = await refund(inv.id, {}, undefined, at(1, end))
          expect(r.refund).toMatchObject({ status: "succeeded", amount: inv.total, subscription_ended: false })
          await expectOneBook(inv.id, inv.total)
          expect(await noteOf(renewal.id)).toHaveLength(0)
          expect((await subscriptionView(c(), shop.tenant.id, at(1, end))).plan.code).toBe("pro")
          // A partial refund of the renewal books against the renewal.
          await refund(renewal.id, { amount: "0.750" }, undefined, at(2, end))
          await expectOneBook(renewal.id, "0.750")
        })

        it("a duplicate payment is refunded with a net-zero receipt and reversal and NO credit note; the invoice and its VAT stand", async () => {
          const { inv, ch } = await subscribePro()
          const dup: any = { ...ch, id: "chg_dupbooks", reference: { ...ch.reference, idempotent: "dupbooks" } }
          tap.charges.set(dup.id, dup)
          const w = tap.chargeHook(dup)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "duplicate_payment", refund: "issued" })
          expect(await creditNotes()).toHaveLength(0)
          const rev = await refundLedger(inv.id)
          expect(rev).toEqual([expect.objectContaining({ amount: `-${inv.total}`, currency_code: "bhd" })])
          const entries = (await ledger()).filter((e: any) => e.invoice_id === inv.id)
          expect(entries.filter((e: any) => e.kind === "overpayment")).toEqual([expect.objectContaining({ amount: inv.total, reference: dup.id })])
          expect(entries.filter((e: any) => e.kind === "adjustment")).toHaveLength(0)
          expect(entries.filter((e: any) => e.kind === "invoice_paid")).toHaveLength(1)
          expect(entries.reduce((a: number, e: any) => a + Number(e.amount), 0)).toBeCloseTo(Number(inv.total), 6) // only the real payment remains
          const row = (await refundRows()).find((x: any) => x.idempotency_key === `stray:${dup.id}`)
          expect(row).toMatchObject({ provider_charge_id: dup.id, status: "succeeded", amount: inv.total, credit_note_id: null })
          // The invoice is untouched: still paid by its own charge, not refunded, and fully refundable.
          expect((await invoices({ id: inv.id }))[0]).toMatchObject({ status: "paid", payment_reference: ch.id, refunded_total: "0", total: inv.total, tax: inv.tax })
          // A redelivery and Tap's own refund notification are replays (a settled row has no credit note, and that is fine).
          await handleTapWebhook(c(), w.headers, w.body, at(1.1))
          const tapRefund = [...tap.refunds.values()].find((x: any) => x.charge_id === dup.id)
          const rw = tap.refundHook(tapRefund)
          expect(await handleTapWebhook(c(), rw.headers, rw.body, at(1.2))).toMatchObject({ result: "replayed" })
          expect(await refundLedger(inv.id)).toHaveLength(1)
          expect(tap.refunds.size).toBe(1)
          // A full admin refund afterwards is allowed and gives the ONE credit note of this invoice.
          expect((await refund(inv.id, {}, undefined, at(2))).refund).toMatchObject({ status: "succeeded", amount: inv.total })
          expect(await noteOf(inv.id)).toHaveLength(1)
          expect(await creditNotes()).toHaveLength(1)
          expect(await refundLedger(inv.id)).toHaveLength(2)
        })

        /**
         * The ledger of one invoice as [kind, amount, reference] triples, in booking order: payment, overpayment, refund.
         * Ordered by kind, not by occurred_at: the original payment is stamped with the real clock (billing.ts
         * recordProviderPayment) while these tests drive the duplicate and refund on the fake clock (T0 + days), so a
         * time sort flipped as soon as the real date passed T0 + 1 day (first red 2026-12-11T09:00Z).
         */
        const BOOKING_ORDER = ["invoice_paid", "overpayment", "refund"]
        const book = async (invId: string) => (await ledger()).filter((e: any) => e.invoice_id === invId).sort((a: any, b: any) => BOOKING_ORDER.indexOf(a.kind) - BOOKING_ORDER.indexOf(b.kind) || +new Date(a.occurred_at) - +new Date(b.occurred_at)).map((e: any) => [e.kind, e.amount, e.reference])
        const reportCollected = async () => ((await subscriptionsReport(c(), { from: new Date("2026-01-01T00:00:00Z"), to: REPORT_TO, timezone: "UTC", interval: "day", environment: "sandbox", limit: 50, offset: 0 } as any)) as any).revenue.collected.find((x: any) => x.currency_code === "bhd")?.amount
        const overviewRefunds = async () => ((await platformOverview(c(), { from: new Date("2026-01-01T00:00:00Z"), to: REPORT_TO, timezone: "UTC", interval: "day", environment: "sandbox", limit: 50, offset: 0 } as any)) as any).by_currency.find((x: any) => x.currency_code === "bhd")
        /** A second successful charge for an invoice that is already paid, whose automatic refund Tap declines (so it is still unreturned). */
        const unreturnedDuplicate = async () => {
          const { inv, ch } = await subscribePro()
          const dup: any = { ...ch, id: "chg_dupadmin", reference: { ...ch.reference, idempotent: "dupadmin" } }
          tap.charges.set(dup.id, dup)
          tap.state.declineRefunds = true
          const w = tap.chargeHook(dup)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "duplicate_payment", refund: "failed" })
          tap.state.declineRefunds = false
          return { inv, ch, dup }
        }
        const original = async (invId: string) => { const i = (await invoices({ id: invId }))[0]; return { number: i.number, total: i.total, tax: i.tax, subtotal: i.subtotal, status: i.status, payment_reference: i.payment_reference, refunded_total: i.refunded_total, paid_at: +new Date(i.paid_at) } }

        it("overpayment: the duplicate is booked as an overpayment receipt and its refund reverses that receipt; the original invoice is untouched and collected revenue stays the one payment", async () => {
          const { inv, ch } = await subscribePro()
          const before = await original(inv.id)
          const dup: any = { ...ch, id: "chg_dupreport", reference: { ...ch.reference, idempotent: "dupreport" } }
          tap.charges.set(dup.id, dup)
          const w = tap.chargeHook(dup)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ result: "duplicate_payment", refund: "issued" })
          expect(await book(inv.id)).toEqual([["invoice_paid", inv.total, ch.id], ["overpayment", inv.total, dup.id], ["refund", `-${inv.total}`, expect.any(String)]])
          expect(await original(inv.id)).toEqual(before)
          expect(await creditNotes()).toHaveLength(0)
          expect(await reportCollected()).toBe(inv.total)
          // A returned overpayment is not a revenue refund: the platform overview shows no refund, and a real refund shows as a positive amount that is deducted.
          expect(await overviewRefunds()).toMatchObject({ refunds_and_credits: "0.000" })
          await refund(inv.id, { amount: "1.000" }, "overview-partial")
          const ov = await overviewRefunds()
          expect(ov.refunds_and_credits).toBe("1.000")
          expect(Number(ov.net_platform_revenue)).toBeCloseTo(Number(ov.gross_platform_revenue) - 1, 6)
        })

        it("admin refund: a normal partial refund still nets the report; returning an overpayment by charge_id books the pair, never a credit note, and leaves the invoice as it was", async () => {
          const { inv, ch, dup } = await unreturnedDuplicate()
          const before = await original(inv.id)
          // The invoice's own refundable amount is not reduced by an unreturned stray, and the stray cannot be reached through the invoice's own charge.
          const r = await refund(inv.id, { charge_id: dup.id, reason: "return the duplicate payment" }, "return-dup-key-1")
          expect(r).toMatchObject({ replayed: false, credit_note: null, refund: { status: "succeeded", amount: inv.total, credit_note_id: null, subscription_ended: false } })
          expect((await refundRows()).find((x: any) => x.id === r.refund.id)).toMatchObject({ provider_charge_id: dup.id, source: "admin" })
          const posted = [...tap.refunds.values()].filter((x: any) => x.charge_id === dup.id)
          expect(posted).toHaveLength(1)
          expect(posted[0]).toMatchObject({ charge_id: dup.id, reason: "duplicate" })
          expect(await book(inv.id)).toEqual([["invoice_paid", inv.total, ch.id], ["overpayment", inv.total, dup.id], ["refund", `-${inv.total}`, posted[0].id]])
          expect(await original(inv.id)).toEqual(before)
          expect(await creditNotes()).toHaveLength(0)
          expect(await reportCollected()).toBe(inv.total)
          expect((await subscriptionView(c(), shop.tenant.id, at(2))).plan.code).toBe("pro")
          // Same key replays; another key finds nothing left to return; Tap saw one refund.
          expect(await refund(inv.id, { charge_id: dup.id, reason: "return the duplicate payment" }, "return-dup-key-1")).toMatchObject({ replayed: true })
          await expect(refund(inv.id, { charge_id: dup.id, reason: "again" }, "return-dup-key-2")).rejects.toMatchObject({ details: { reason: "nothing_to_refund" } })
          expect([...tap.refunds.values()]).toHaveLength(1)
          // The invoice's own charge is refunded through the normal path (that one is a credit note, and nets the report).
          await refund(inv.id, { amount: "1.000" }, "partial-after-dup")
          expect(await creditNotes()).toHaveLength(1)
          expect(await reportCollected()).toBe(fmt(Number(inv.total) - 1))
        })

        it("admin refund by charge_id is refused unless the charge is a captured, unapplied charge of THIS invoice", async () => {
          const { inv, ch, dup } = await unreturnedDuplicate()
          const err = (body: any, key: string) => refund(inv.id, { reason: "return it", ...body }, key).catch((e: any) => `${e.code}:${e.details?.reason}`)
          expect(await err({ charge_id: ch.id }, "cid-key-0001")).toBe("conflict:charge_pays_invoice")
          expect(await err({ charge_id: dup.id, amount: "1.000" }, "cid-key-0002")).toBe("invalid_input:charge_return_is_whole")
          expect(await err({ charge_id: dup.id, end_subscription: true }, "cid-key-0003")).toBe("invalid_input:charge_return_is_whole")
          expect(await err({ charge_id: "chg_unknown" }, "cid-key-0004")).toBe("conflict:charge_not_refundable")
          const other: any = { ...dup, id: "chg_other", metadata: { ...dup.metadata, invoice_id: "binv_other" } }
          tap.charges.set(other.id, other)
          expect(await err({ charge_id: other.id }, "cid-key-0005")).toBe("conflict:charge_not_refundable")
          const pending: any = { ...dup, id: "chg_notcaptured", status: "INITIATED" }
          tap.charges.set(pending.id, pending)
          expect(await err({ charge_id: pending.id }, "cid-key-0006")).toBe("conflict:charge_not_refundable")
          expect((await refundRows()).filter((x: any) => x.source === "admin")).toHaveLength(0)
          expect([...tap.refunds.values()]).toHaveLength(0)
        })

        it("a refund Tap says is already done is parked for review; closing it as succeeded books the overpayment pair and no credit note", async () => {
          const { inv, dup } = await unreturnedDuplicate()
          tap.state.alreadyRefunded = true
          const r = await refund(inv.id, { charge_id: dup.id, reason: "return the duplicate payment" }, "return-dup-key-3")
          expect(r.refund).toMatchObject({ status: "pending", failure_reason: "possibly_already_refunded" })
          expect(await book(inv.id)).toHaveLength(1)
          const closed = await closeRefund(c(), r.refund.id, { outcome: "succeeded", note: "checked in the Tap dashboard" }, { actor: "user:admin_it", now: at(2) })
          expect(closed.refund).toMatchObject({ status: "succeeded", credit_note_id: null })
          expect((await book(inv.id)).map((e: any) => e[0])).toEqual(["invoice_paid", "overpayment", "refund"])
          expect(await creditNotes()).toHaveLength(0)
          expect((await original(inv.id)).refunded_total).toBe("0")
        })

        it("the daily sweep finishes a stray refund row left pending: overpayment pair, no credit note, invoice unchanged", async () => {
          const { inv, ch } = await subscribePro()
          const before = await original(inv.id)
          const dup: any = { ...ch, id: "chg_dupsweep" }
          tap.charges.set(dup.id, dup)
          const row = await billing().createBillingRefunds({
            tenant_id: shop.tenant.id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: "sandbox", source: "provider_refund", provider_refund_id: `stray:${dup.id}`, provider_charge_id: dup.id,
            currency_code: "bhd", amount: inv.total, reason: "Charge refunded in full: duplicate payment", status: "pending", end_subscription: false, idempotency_key: `stray:${dup.id}`, request_hash: `stray:${dup.id}`, requested_by: "system:tap-billing",
          })
          expect(await reconcilePendingRefunds(c(), at(3))).toMatchObject({ settled: 1, pending: 0, failed: 0 })
          expect((await refundRows()).find((x: any) => x.id === row.id)).toMatchObject({ status: "succeeded", credit_note_id: null })
          expect(await book(inv.id)).toEqual([["invoice_paid", inv.total, ch.id], ["overpayment", inv.total, dup.id], ["refund", `-${inv.total}`, `stray:${dup.id}`]])
          expect(await original(inv.id)).toEqual(before)
          expect(await creditNotes()).toHaveLength(0)
          expect(await reconcilePendingRefunds(c(), at(4))).toMatchObject({ checked: 0 })
          expect(await book(inv.id)).toHaveLength(3)
        })

        it("an admin return and a later webhook redelivery of the same duplicate charge never refund it twice", async () => {
          const { inv, dup } = await unreturnedDuplicate()
          await refund(inv.id, { charge_id: dup.id, reason: "return the duplicate payment" }, "return-dup-key-4")
          const w = tap.chargeHook(dup)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(2))).toMatchObject({ result: "duplicate_payment" })
          expect([...tap.refunds.values()].filter((x: any) => x.charge_id === dup.id)).toHaveLength(1)
          expect((await book(inv.id)).filter((e: any) => e[0] === "refund")).toHaveLength(1)
          expect(await creditNotes()).toHaveLength(0)
        })

        it("a second, different Tap refund object for a refund we already hold is flagged, never swallowed as a replay", async () => {
          const { inv, ch } = await subscribePro()
          const r = await refund(inv.id, { amount: "1.000" })
          const extra = tap.portalRefund(ch.id, 1)
          ;(extra as any).reference = { merchant: r.refund.id, idempotent: r.refund.id }
          ;(extra as any).metadata = { refund_id: r.refund.id, tenant_id: shop.tenant.id }
          const w = tap.refundHook(extra)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(2))).toMatchObject({ result: "needs_review", reason: "tap_created_second_refund" })
          expect(await creditNotes()).toHaveLength(1)
          const gov = c().resolve(AGENT_GOVERNANCE_MODULE) as any
          expect((await gov.listAuditLogs({ capability: "billing.subscription.tap_second_refund" }, { take: 5 })).length).toBe(1)
        })

        it("a capture on a void invoice is refunded and booked as a net-zero pair on that invoice, without a credit note", async () => {
          const a = (await billing().listBillingAccounts({ tenant_id: shop.tenant.id }, { take: 1 }))[0]
          await billing().updateBillingAccounts({ id: a.id, trials_used: { ...(a.trials_used ?? {}), pro: "2026-01-01T00:00:00.000Z" } })
          const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: `buy-void-${++n}`, now: T0 })
          const [open] = await invoices({ status: "open" })
          // The invoice's created_at is stamped by the database (real clock) while T0 is fixed, and a hosted invoice is voided once it
          // is older than a week by that created_at. Anchor the whole later timeline to it so the test holds on any real date
          // (it went red on 2026-12-23T09:00Z, when real "now" passed T0 + 13 days, i.e. at(20) - 7 days).
          const afterCreated = (days: number) => at(days, new Date(open.created_at))
          expect(await reconcileHostedCharges(c(), afterCreated(8))).toMatchObject({ voided: 1 })
          expect((await invoices({ id: open.id }))[0].status).toBe("void")
          const chg = tap.pay((r.change.instruction as any).charge_id)
          const w = tap.chargeHook(chg)
          expect(await handleTapWebhook(c(), w.headers, w.body, afterCreated(9))).toMatchObject({ result: "invoice_not_open", refund: "issued" })
          expect(await creditNotes()).toHaveLength(0)
          expect(await refundLedger(open.id)).toEqual([expect.objectContaining({ amount: `-${open.total}`, currency_code: "bhd" })])
          const net = (await ledger()).filter((e: any) => e.invoice_id === open.id).reduce((x: number, e: any) => x + Number(e.amount), 0)
          expect(net).toBeCloseTo(0, 6)
          expect((await ledger()).filter((e: any) => e.invoice_id === open.id).map((e: any) => e.kind).sort()).toEqual(["overpayment", "refund"])
          expect((await invoices({ id: open.id }))[0]).toMatchObject({ status: "void", number: open.number, total: open.total })
          await handleTapWebhook(c(), w.headers, w.body, afterCreated(10))
          expect(await refundLedger(open.id)).toHaveLength(1)
          expect(await creditNotes()).toHaveLength(0)
          expect((await refundRows()).filter((x: any) => x.idempotency_key === `stray:${chg.id}`)).toEqual([expect.objectContaining({ status: "succeeded", credit_note_id: null })])
        })
      })

      describe("review safeguards", () => {
        const stuck = async (inv: any, key: string) => {
          tap.state.alreadyRefunded = true
          await refund(inv.id, { amount: "3.000" }, key)
          tap.state.alreadyRefunded = false
          return (await refundRows()).find((x: any) => x.idempotency_key === key)
        }

        it("a refund closed by hand as failed that later arrives REFUNDED is settled with an alert, or kept in review when it would over-refund", async () => {
          const { inv } = await subscribePro()
          const row = await stuck(inv, "revive-key-0001")
          await closeRefund(c(), row.id, { outcome: "failed", note: "not in Tap portal" }, { actor: "user:admin_it" })
          // Within the limit: settled, with an alert.
          const re: any = { id: "re_revive1", object: "refund", live_mode: false, charge_id: row.provider_charge_id, amount: 3, currency: "BHD", reason: "x", reference: { merchant: row.id, idempotent: row.id }, metadata: { refund_id: row.id, tenant_id: shop.tenant.id }, status: "REFUNDED", created: "1765357300000" }
          tap.refunds.set(re.id, re)
          const w = tap.refundHook(re)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(2))).toMatchObject({ result: "succeeded" })
          expect(await strayAlerts(`sub-refund-revived:${row.id}`)).toHaveLength(1)
          expect(await creditNotes()).toHaveLength(1)
          expect((await invoices({ id: inv.id }))[0].refunded_total).toBe("3.000")
          // Over the limit: the invoice was refunded again meanwhile, so the revived refund goes back to review and books nothing.
          const second = await stuck(inv, "revive-key-0002")
          await closeRefund(c(), second.id, { outcome: "failed", note: "not in Tap portal" }, { actor: "user:admin_it" })
          await refund(inv.id, { amount: fmt(Number(inv.total) - 3 - 1) }, undefined, at(3)) // leaves 1.000, less than the 3.000 that is about to revive
          const re2: any = { ...re, id: "re_revive2", reference: { merchant: second.id, idempotent: second.id }, metadata: { refund_id: second.id, tenant_id: shop.tenant.id } }
          tap.refunds.set(re2.id, re2)
          const w2 = tap.refundHook(re2)
          expect(await handleTapWebhook(c(), w2.headers, w2.body, at(4))).toMatchObject({ result: "needs_review", reason: "revived_refund_over_limit" })
          expect(await strayAlerts(`sub-refund-revived-over:${second.id}`)).toHaveLength(1)
          const after = (await refundRows()).find((x: any) => x.id === second.id)
          expect(after).toMatchObject({ status: "pending", failure_reason: "revived_refund_over_limit", credit_note_id: null })
          expect((await invoices({ id: inv.id }))[0].refunded_total).toBe(fmt(Number(inv.total) - 1))
          // It cannot be closed as succeeded; it can only be failed.
          await expect(closeRefund(c(), second.id, { outcome: "succeeded", note: "looks fine" }, { actor: "u" })).rejects.toMatchObject({ code: "conflict", details: { reason: "needs_correction" } })
          expect((await closeRefund(c(), second.id, { outcome: "failed", note: "over limit, corrected" }, { actor: "u" })).refund.status).toBe("failed")
        })

        it("a row flagged amount_mismatch or charge_mismatch cannot be closed as succeeded (409 needs_correction), but can be failed", async () => {
          const { inv } = await subscribePro()
          tap.state.refundStatus = "PENDING"
          const r = await refund(inv.id, { amount: "2.000" }, "mismatch-key-01")
          const re = [...tap.refunds.values()][0]
          re.amount = 1 // Tap's refund no longer matches our row
          re.status = "REFUNDED"
          const w = tap.refundHook(re)
          expect(await handleTapWebhook(c(), w.headers, w.body, at(1))).toMatchObject({ reason: "amount_mismatch" })
          expect((await refundRows())[0]).toMatchObject({ status: "pending", failure_reason: "amount_mismatch" })
          await expect(closeRefund(c(), r.refund.id, { outcome: "succeeded", note: "looks right" }, { actor: "u" })).rejects.toMatchObject({ code: "conflict", details: { reason: "needs_correction", failure_reason: "amount_mismatch" } })
          expect(await creditNotes()).toHaveLength(0)
          expect((await closeRefund(c(), r.refund.id, { outcome: "failed", note: "wrong amount at Tap" }, { actor: "u" })).refund.status).toBe("failed")
        })

        it("the sweep takes refunds with no failure_reason before rows parked in review", async () => {
          const { inv } = await subscribePro()
          tap.state.alreadyRefunded = true
          await refund(inv.id, { amount: "1.000" }, "parked-key-001") // parked: possibly_already_refunded
          tap.state.alreadyRefunded = false
          tap.state.loseRefundAnswer = true
          await expect(refund(inv.id, { amount: "2.000" }, "fresh-key-0001")).rejects.toMatchObject({ details: { reason: "tap_unavailable" } })
          const order: string[] = []
          const orig = tap.transport
          setTapBillingTransport((async (q: any) => { if (q.method === "POST" && q.path === "/v2/refunds") order.push(q.body.metadata.refund_id); return orig(q) }) as any)
          await reconcilePendingRefunds(c(), at(1))
          const rows = await refundRows()
          const fresh = rows.find((x: any) => x.idempotency_key === "fresh-key-0001"), parked = rows.find((x: any) => x.idempotency_key === "parked-key-001")
          expect(order[0]).toBe(fresh.id)
          expect(order).toContain(parked.id)
          expect(order.indexOf(fresh.id)).toBeLessThan(order.indexOf(parked.id))
        })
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

        it("the idempotency probe shows Tap returning the same charge and the same refund for a repeated reference, QA business only", async () => {
          const { inv } = await subscribePro(qa, T0)
          const r = await requestRefund(c(), inv.id, { amount: "1.000", reason: "probe", end_subscription: false }, { key: "probe-refund-key", actor: "user:admin_it", now: at(1) })
          const posts = () => tap.calls.filter((x) => x.method === "POST" && x.path === "/v2/refunds").length
          const before = posts()
          const out: any = await qaIdempotencyProbe(c(), adminActor(), await tenantOf(qa), { refund_id: r.refund.id })
          expect(out.charge).toMatchObject({ same: true, verdict: "same_id" })
          expect(out.refund).toMatchObject({ same: true, verdict: "same_id", ours: r.refund.provider_refund_id })
          expect(JSON.stringify(out)).not.toContain(KEY)
          expect(posts()).toBe(before + 1)
          expect(tap.refunds.size).toBe(1)
          // Not for a real business, and only for a succeeded admin refund of this business.
          expect(await code(qaIdempotencyProbe(c(), adminActor(), await tenantOf(shop), {}))).toBe("forbidden:qa_only")
          expect(await code(qaIdempotencyProbe(c(), adminActor(), await tenantOf(qa), { refund_id: "bref_nope" }))).toBe("conflict:probe_refund_invalid")
        })

        it("the probe records new_id (and raises an alert) when Tap does not honour the reference, so the evidence is never a false PASS", async () => {
          const { inv } = await subscribePro(qa, T0)
          const r = await requestRefund(c(), inv.id, { amount: "1.000", reason: "probe", end_subscription: false }, { key: "probe-refund-again", actor: "user:admin_it", now: at(1) })
          tap.state.ignoreIdempotent = true
          const out: any = await qaIdempotencyProbe(c(), adminActor(), await tenantOf(qa), { refund_id: r.refund.id })
          expect(out.charge).toMatchObject({ same: false, verdict: "new_id" })
          expect(out.refund).toMatchObject({ same: false, verdict: "new_id", ours: r.refund.provider_refund_id })
          expect(out.refund.tap_returned).not.toBe(out.refund.ours)
          const gov = c().resolve(AGENT_GOVERNANCE_MODULE) as any
          expect((await gov.listAuditLogs({ capability: "billing.subscription.tap_ignored_idempotent_reference" }, { take: 5 })).length).toBe(1)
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
