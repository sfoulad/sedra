import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BILLING_MODULE } from "../../src/modules/billing"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { ensureAccount, importProviderFees, platformRevenue } from "../../src/lib/foulad/billing"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { invalidateModuleGate } from "../../src/lib/foulad/business-modules"
import { countUsage } from "../../src/lib/foulad/usage-limits"
import { applySubscriptionEvent, advanceSubscriptions, cancelSubscription, changeSubscription, subscriptionView } from "../../src/lib/foulad/subscriptions/service"
import { handleTapWebhook } from "../../src/lib/foulad/subscriptions/tap-flow"
import { setTapBillingTransport, tapWebhookHashValid } from "../../src/lib/foulad/subscriptions/tap-billing"
import { tapHashString } from "../../src/lib/foulad/gateways/tap"
import { SUBSCRIPTION_CHARGING_LIVE, setChargingLiveOverrideForTests } from "../../src/lib/foulad/subscriptions/charging-guard"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { createInvoice } from "../../src/lib/foulad/billing"

jest.setTimeout(240 * 1000)

const KEY = "sk_test_" + "a".repeat(24)
const DAY = 86_400_000
const T0 = new Date("2026-12-10T09:00:00Z")
const at = (days: number, from = T0) => new Date(from.getTime() + days * DAY)

/**
 * A stateful in-memory Tap. It never touches the network: the billing code sends every request through the injected
 * transport. Hosted charges stay INITIATED until the test "pays" them; saved-method charges are CAPTURED (or DECLINED
 * while `decline` is set) at once. Charges are idempotent by `reference.idempotent`, like Tap's.
 */
function fakeTap() {
  const charges = new Map<string, any>()
  const byIdem = new Map<string, string>()
  const calls: Array<{ method: string; path: string; body?: any }> = []
  let seq = 0
  const state = { decline: false, down: false, mismatchAmount: false, pending: false, refundDown: false }
  const refunds = new Map<string, any>()
  const transport = async (r: { method: string; path: string; body?: any; secret_key: string }) => {
    calls.push({ method: r.method, path: r.path, body: r.body })
    if (state.down) throw new (require("../../src/lib/foulad/subscriptions/tap-billing").TapTransportError)("down")
    expect(r.secret_key).toBe(KEY)
    if (r.method === "POST" && r.path === "/v2/tokens") return { status: 200, ok: true, json: { id: `tok_${++seq}` } }
    if (r.method === "POST" && r.path === "/v2/charges") {
      const b = r.body
      const prior = byIdem.get(b.reference.idempotent)
      if (prior) return { status: 200, ok: true, json: charges.get(prior) }
      const id = `chg_${++seq}`
      const merchantInitiated = b.customer_initiated === false
      const ch: any = {
        id, object: "charge", live_mode: false, amount: b.amount, currency: b.currency, metadata: b.metadata, reference: b.reference, customer_initiated: b.customer_initiated,
        status: merchantInitiated ? (state.pending ? "PENDING" : state.decline ? "DECLINED" : "CAPTURED") : "INITIATED", transaction: { url: `https://tap.test/pay/${id}`, created: "1765357200000" },
        customer: merchantInitiated ? b.customer : undefined, payment_agreement: merchantInitiated ? b.payment_agreement : undefined,
        source: { payment_method: "VISA" },
      }
      if (merchantInitiated && state.mismatchAmount) ch.amount = Number(b.amount) + 1
      charges.set(id, ch); byIdem.set(b.reference.idempotent, id)
      return { status: 200, ok: true, json: ch }
    }
    if (r.method === "POST" && r.path === "/v2/refunds") {
      if (state.refundDown) return { status: 400, ok: false, json: { errors: [{ description: "refund refused" }] } }
      const prior = refunds.get(r.body.reference.idempotent)
      if (prior) return { status: 200, ok: true, json: prior }
      const rf = { id: `re_${++seq}`, status: "PENDING", charge_id: r.body.charge_id, amount: r.body.amount, currency: r.body.currency, reference: r.body.reference }
      refunds.set(r.body.reference.idempotent, rf)
      return { status: 200, ok: true, json: rf }
    }
    const m = /^\/v2\/charges\/(.+)$/.exec(r.path)
    if (r.method === "GET" && m) return charges.has(m[1]) ? { status: 200, ok: true, json: charges.get(m[1]) } : { status: 404, ok: false, json: { errors: [{ description: "not found" }] } }
    return { status: 404, ok: false, json: {} }
  }
  /** The customer completes the hosted page: 3DS passed, card saved, agreement created. */
  const pay = (id: string, o: { benefit?: boolean; tenant_id?: string } = {}) => {
    const ch = charges.get(id)
    ch.status = "CAPTURED"
    if (o.benefit) ch.source = { payment_method: "BENEFIT" }
    else { ch.customer = { id: "cus_1" }; ch.card = { id: "card_1", brand: "VISA", last_four: "4242" }; ch.payment_agreement = { id: "agr_1" } }
    if (o.tenant_id) ch.metadata = { ...ch.metadata, tenant_id: o.tenant_id }
    return ch
  }
  const webhook = (ch: any, claimedTenant?: string) => {
    const body: any = { id: ch.id, amount: ch.amount, currency: ch.currency, status: ch.status, reference: ch.reference, transaction: ch.transaction, metadata: claimedTenant ? { ...ch.metadata, tenant_id: claimedTenant } : ch.metadata }
    const hashstring = crypto.createHmac("sha256", KEY).update(tapHashString(body)).digest("hex")
    return { headers: { hashstring }, body }
  }
  const saved = () => [...charges.values()].filter((c) => c.customer_initiated === false)
  /** A merchant-initiated charge that was PENDING at first ends up captured or declined. */
  const settle = (id: string, status: "CAPTURED" | "DECLINED") => { charges.get(id).status = status }
  return { transport, charges, calls, state, pay, webhook, saved, refunds, settle }
}

/**
 * Subscription lifecycle on real Postgres with a fake Tap: trials, renewal success, failure with retries and recovery,
 * grace expiry back to the free package, a double run of the daily job, concurrent changes, webhook replay and tenant
 * mismatch, proration, estimated and provider fees, no data deleted on a downgrade, and the production charging guard.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("subscription lifecycle", () => {
      let shop: any
      let tap: ReturnType<typeof fakeTap>
      const c = () => getContainer()
      const billing = () => c().resolve(BILLING_MODULE) as any
      const account = async () => (await billing().listBillingAccounts({ tenant_id: shop.tenant.id }, { take: 1 }))[0]
      const invoices = (f: any = {}) => billing().listBillingInvoices({ tenant_id: shop.tenant.id, ...f }, { take: 100, order: { created_at: "ASC" } })
      const events = (f: any = {}) => billing().listBillingSubscriptionEvents({ tenant_id: shop.tenant.id, ...f }, { take: 200 })
      const ledger = () => billing().listBillingLedgerEntries({ tenant_id: shop.tenant.id }, { take: 100 })
      const owner = () => ({ type: "user" as const, id: "user_it_sub_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      const manager = () => ({ type: "user" as const, id: "user_it_sub_mgr", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "manager" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any, tenant = shop.tenant.handle, key = `it-sub-${++n}-${Date.now()}`, channel: "app" | "mcp" = "app") =>
        invokeCapability(c(), actor, { capability, tenant, input, idempotency_key: key }, { channel }) as Promise<any>

      /** Pro monthly through a hosted Tap page, paid by the customer; leaves a saved card. Returns the charge. */
      const subscribePro = async (now = T0, cycle: "monthly" | "yearly" = "monthly", plan = "pro") => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { ...(a.trials_used ?? {}), [plan]: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: plan, cycle }, { key: `buy-${plan}-${cycle}`, now })
        expect(r.change).toMatchObject({ action: "purchase_started", effective: "requires_purchase", instruction: { kind: "redirect" } })
        const ch = tap.pay((r.change.instruction as any).charge_id)
        const { headers, body } = tap.webhook(ch)
        const w = await handleTapWebhook(c(), headers, body, now)
        expect(w).toMatchObject({ received: true, result: "paid" })
        return ch
      }

      beforeAll(() => {
        process.env.SEDRA_BILLING_TAP_MODE = "sandbox"
        process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY
      })
      afterEach(() => setChargingLiveOverrideForTests(null))
      const alerts = async (chargeId: string) => (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ idempotency_key: `sub-charge-alert:${chargeId}` }, { take: 5 })
      afterAll(() => {
        delete process.env.SEDRA_BILLING_TAP_MODE
        delete process.env.SEDRA_BILLING_TAP_SECRET_KEY
        setTapBillingTransport()
      })
      beforeEach(async () => {
        tap = fakeTap()
        setTapBillingTransport(tap.transport as any)
        await seedCommercialPackages(c())
        shop = await provisionTenant(c(), { handle: `sub-shop-${Date.now()}-${++n}`, name: "Subscription Shop", currency_code: "bhd" } as any)
        await ensureAccount(c(), shop.tenant.id)
      })

      /* ---------------------------------------------------------------- trials */

      it("starts the offer's trial once per plan, ends it on the free package, and never charges", async () => {
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "trial", now: T0 })
        expect(r.change).toMatchObject({ action: "trial_started", effective: "now" })
        expect(r).toMatchObject({ plan: { code: "pro" }, status: "trialing", trial: { used: { pro: expect.any(String) } }, charging_live: false })
        expect(r.trial.ends_at).toBe(at(14).toISOString())
        expect(tap.calls).toHaveLength(0)

        // Replaying the same request returns the same result and writes nothing more.
        const before = (await events()).length
        const again = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "trial", now: T0 })
        expect(again.change).toMatchObject({ replayed: true })
        expect((await events()).length).toBe(before)

        const day13 = await advanceSubscriptions(c(), at(13))
        expect(day13.transitions).toEqual({})
        const end = await advanceSubscriptions(c(), at(14))
        expect(end.transitions).toEqual({ trial_expired: 1 })
        expect(await subscriptionView(c(), shop.tenant.id, at(14))).toMatchObject({ plan: { code: "start" }, status: "complimentary" })
        // The job run twice is the same as once.
        expect((await advanceSubscriptions(c(), at(14))).transitions).toEqual({})

        // A second trial of the same plan is not offered: choosing pro again needs a purchase.
        const second = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "second", now: at(15) })
        expect(second.change.action).toBe("purchase_started")
        expect(tap.calls.every((x) => !x.body || x.path !== "/v2/tokens")).toBe(true)
      })

      /* ---------------------------------------------------------------- first purchase */

      it("buys through a hosted 3DS page that saves the card, and the plan changes only once Tap says paid", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "buy", now: T0 })
        expect(r.change.instruction).toMatchObject({ kind: "redirect", url: expect.stringContaining("https://tap.test/pay/") })
        expect(r.plan.code).not.toBe("pro") // nothing is applied before payment
        expect(r.open_invoice).toMatchObject({ kind: "initial", payment_url: expect.any(String), currency_code: "bhd" })
        const hosted = tap.calls.find((x) => x.path === "/v2/charges")!.body
        expect(hosted).toMatchObject({ customer_initiated: true, threeDSecure: true, save_card: true, currency: "BHD", metadata: { tenant_id: shop.tenant.id, invoice_id: r.open_invoice!.id } })
        // 9.900: this business is not VAT registered, so no VAT line (VAT is added by createInvoice when configured)
        expect(hosted.amount).toBe(9.9)

        // A webhook for a charge Tap has not captured changes nothing.
        const ch = tap.charges.get((r.change.instruction as any).charge_id)
        const pending = tap.webhook(ch)
        expect(await handleTapWebhook(c(), pending.headers, pending.body, T0)).toMatchObject({ result: "pending" })
        expect((await subscriptionView(c(), shop.tenant.id, T0)).plan.code).not.toBe("pro")

        tap.pay(ch.id)
        const paid = tap.webhook(ch)
        expect(await handleTapWebhook(c(), paid.headers, paid.body, T0)).toMatchObject({ result: "paid" })
        const v = await subscriptionView(c(), shop.tenant.id, T0)
        expect(v).toMatchObject({ plan: { code: "pro" }, cycle: "monthly", status: "active", provider: "tap", mode: "sandbox", auto_renews: true, open_invoice: null, payment_method: { kind: "card", brand: "VISA", last4: "4242", auto_renew_supported: true } })
        expect(v.current_period_end).toBe("2027-01-10T09:00:00.000Z") // one calendar month from the purchase
        const [inv] = await invoices()
        expect(inv).toMatchObject({ status: "paid", payment_method: "tap", payment_reference: ch.id, provider: "tap", kind: "initial", mode: "sandbox", total: "9.900" })
      })

      it("records the 5% fee as an estimate with its net amount, in the invoice and the ledger, and replaces it with the actual fee", async () => {
        const ch = await subscribePro()
        const [inv] = await invoices()
        expect(inv).toMatchObject({ fee_source: "estimated", fee_rate: "0.05", fee_amount: "0.495", net_amount: "9.405" }) // 5% of 9.900
        const rows = (await ledger()).filter((l: any) => l.provider === "tap")
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ fee_source: "estimated", fee_amount: "0.495", net_amount: "9.405" })

        const win = { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) } // ledger rows carry the real recording time
        const rev = await platformRevenue(c(), win)
        expect(rev.live).toEqual([])
        expect(rev.sandbox_test[0]).toMatchObject({ currency_code: "bhd", fee_estimated: "0.495", fee_actual: "0.000", net_amount: "9.405", fees_are_estimated: true })

        // Reconciliation input keyed by charge id: idempotent, sets the source to provider.
        const res = await importProviderFees(c(), [{ charge_id: ch.id, fee_amount: "0.432" }])
        expect(res).toMatchObject({ updated: 1 })
        const [after] = await invoices()
        expect(after).toMatchObject({ fee_source: "provider", fee_amount: "0.432", net_amount: "9.468" })
        expect((await ledger()).filter((l: any) => l.provider === "tap")[0]).toMatchObject({ fee_source: "provider", fee_amount: "0.432", net_amount: "9.468" })
        const again = await importProviderFees(c(), [{ charge_id: ch.id, fee_amount: "0.432" }, { charge_id: "chg_unknown", fee_amount: "1.000" }])
        expect(again.updated).toBe(0)
        expect(again.rows.map((x) => x.result)).toEqual(["unchanged", "not_found"])
        expect((await ledger()).filter((l: any) => l.provider === "tap")).toHaveLength(1)
        expect((await platformRevenue(c(), win)).sandbox_test[0]).toMatchObject({ fee_actual: "0.432", fee_estimated: "0.000", net_amount: "9.468", fees_are_estimated: false })
      })

      /* ---------------------------------------------------------------- renewals */

      it("renews on the saved card with a token and a merchant-initiated charge, and a second run of the job charges nothing", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        expect((await advanceSubscriptions(c(), at(-1, end))).charged).toBe(0)

        const r1 = await advanceSubscriptions(c(), end)
        expect(r1).toMatchObject({ charged: 1, charge_failed: 0 })
        const renewal = tap.saved()
        expect(renewal).toHaveLength(1)
        expect(tap.calls.filter((x) => x.path === "/v2/tokens")[0].body).toEqual({ saved_card: { card_id: "card_1", customer_id: "cus_1" } })
        expect(renewal[0]).toMatchObject({ customer_initiated: false, payment_agreement: { id: "agr_1" } })

        const v = await subscriptionView(c(), shop.tenant.id, end)
        expect(v).toMatchObject({ plan: { code: "pro" }, status: "active" })
        expect(new Date(v.current_period_end!).getTime()).toBeGreaterThan(end.getTime() + 27 * DAY)
        const paid = (await invoices({ kind: "renewal" }))
        expect(paid).toHaveLength(1)
        expect(paid[0]).toMatchObject({ status: "paid", payment_method: "tap", payment_reference: renewal[0].id, fee_source: "estimated", fee_amount: "0.495", net_amount: "9.405" })

        // Same job, same moment, and an hour later: no second invoice, no second charge.
        const r2 = await advanceSubscriptions(c(), end)
        const r3 = await advanceSubscriptions(c(), new Date(end.getTime() + 3_600_000))
        expect(r2.charged + r3.charged).toBe(0)
        expect(tap.saved()).toHaveLength(1)
        expect(await invoices({ kind: "renewal" })).toHaveLength(1)
      })

      it("a failed renewal goes past due with grace, retries on days 1, 3 and 6, and a later success recovers the plan", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.decline = true
        const r0 = await advanceSubscriptions(c(), end)
        expect(r0).toMatchObject({ charged: 0, charge_failed: 1 })
        let v = await subscriptionView(c(), shop.tenant.id, end)
        expect(v).toMatchObject({ plan: { code: "pro" }, status: "past_due", grace_ends_at: at(7, end).toISOString() })
        expect(tap.saved()).toHaveLength(1)

        // Nothing is tried between the retry days, however often the job runs.
        await advanceSubscriptions(c(), at(0.5, end))
        await advanceSubscriptions(c(), at(0.7, end))
        expect(tap.saved()).toHaveLength(1)
        await advanceSubscriptions(c(), at(1, end))
        expect(tap.saved()).toHaveLength(2)
        await advanceSubscriptions(c(), at(2, end))
        expect(tap.saved()).toHaveLength(2)
        await advanceSubscriptions(c(), at(3, end))
        expect(tap.saved()).toHaveLength(3)

        // The card works again on day 6: the invoice is paid, the business is active, the new period starts from the old end.
        tap.state.decline = false
        const rec = await advanceSubscriptions(c(), at(6, end))
        expect(rec).toMatchObject({ charged: 1 })
        expect(tap.saved()).toHaveLength(4)
        v = await subscriptionView(c(), shop.tenant.id, at(6, end))
        expect(v).toMatchObject({ plan: { code: "pro" }, status: "active", grace_ends_at: null })
        const [inv] = await invoices({ kind: "renewal" })
        expect(inv).toMatchObject({ status: "paid", attempts: 4 })
        // Each attempt had its own idempotency reference derived from the invoice and attempt number.
        const refs = tap.saved().map((x) => x.reference.idempotent)
        expect(new Set(refs).size).toBe(4)
        expect(refs.every((x: string) => x.startsWith(`sub_${inv.id}_`))).toBe(true)
        expect((await advanceSubscriptions(c(), at(6, end))).charged).toBe(0)
        expect(tap.saved()).toHaveLength(4)
      })

      it("when grace ends unpaid the business falls back to Start (complimentary) and nothing more is charged", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.decline = true
        await advanceSubscriptions(c(), end)
        for (const d of [1, 3, 6]) await advanceSubscriptions(c(), at(d, end))
        expect(tap.saved()).toHaveLength(4)
        const lapse = await advanceSubscriptions(c(), at(7, end))
        expect(lapse.transitions).toEqual({ grace_expired: 1 })
        expect(await subscriptionView(c(), shop.tenant.id, at(7, end))).toMatchObject({ plan: { code: "start" }, status: "complimentary", grace_ends_at: null })
        await advanceSubscriptions(c(), at(30, end))
        expect(tap.saved()).toHaveLength(4)
        expect(await invoices({ kind: "renewal", status: "paid" })).toHaveLength(0)
        const types = (await events()).map((e: any) => e.type)
        expect(types).toEqual(expect.arrayContaining(["purchased", "payment_failed", "grace_expired"]))
      })

      it("a transport failure does not consume an attempt, and the same attempt never charges twice", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.down = true
        const down = await advanceSubscriptions(c(), end)
        expect(down.charge_failed).toBe(0)
        expect(tap.saved()).toHaveLength(0)
        tap.state.down = false
        const up = await advanceSubscriptions(c(), at(0.1, end))
        expect(up.charged).toBe(1)
        const [inv] = await invoices({ kind: "renewal" })
        expect(inv).toMatchObject({ status: "paid", attempts: 1 })
        expect(tap.saved()).toHaveLength(1)
      })

      it("a renewal charge whose amount does not match the invoice is never counted as paid", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.mismatchAmount = true
        const r = await advanceSubscriptions(c(), end)
        expect(r).toMatchObject({ charged: 0, charge_failed: 1 })
        expect(await invoices({ kind: "renewal", status: "paid" })).toHaveLength(0)
        expect((await subscriptionView(c(), shop.tenant.id, end)).status).toBe("past_due")
      })

      it("a method that cannot be renewed automatically (BENEFIT) gets an open invoice with a customer-initiated pay link, never a charge", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", payer: "benefit" }, { key: "benefit", now: T0 })
        expect(tap.calls.find((x) => x.path === "/v2/charges")!.body).toMatchObject({ save_card: false, source: { id: "src_bh.benefit" } })
        const ch = tap.pay((r.change.instruction as any).charge_id, { benefit: true })
        const w = tap.webhook(ch)
        expect(await handleTapWebhook(c(), w.headers, w.body, T0)).toMatchObject({ result: "paid" })
        const v = await subscriptionView(c(), shop.tenant.id, T0)
        expect(v).toMatchObject({ plan: { code: "pro" }, auto_renews: false, payment_method: { kind: "benefit", auto_renew_supported: false } })

        const end = new Date(v.current_period_end!)
        await advanceSubscriptions(c(), end)
        expect(tap.saved()).toHaveLength(0)
        expect(tap.calls.some((x) => x.path === "/v2/tokens")).toBe(false)
        const after = await subscriptionView(c(), shop.tenant.id, end)
        expect(after.open_invoice).toMatchObject({ kind: "renewal", payment_url: expect.stringContaining("https://tap.test/pay/") })
        // Paying that link renews the subscription.
        const link = tap.charges.get([...tap.charges.keys()].pop()!)
        tap.pay(link.id, { benefit: true })
        const pw = tap.webhook(link)
        expect(await handleTapWebhook(c(), pw.headers, pw.body, end)).toMatchObject({ result: "paid" })
        expect(await subscriptionView(c(), shop.tenant.id, end)).toMatchObject({ plan: { code: "pro" }, status: "active", open_invoice: null })
      })

      it("an Apple Pay charge is reusable only when Tap returned both a payment agreement and a saved card", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "ap", now: T0 })
        const ch = tap.pay((r.change.instruction as any).charge_id)
        ch.source = { payment_method: "APPLE_PAY" }
        delete ch.payment_agreement // Tap returned a card but no agreement
        const w = tap.webhook(ch)
        expect(await handleTapWebhook(c(), w.headers, w.body, T0)).toMatchObject({ result: "paid" })
        expect(await subscriptionView(c(), shop.tenant.id, T0)).toMatchObject({ plan: { code: "pro" }, auto_renews: false })
        expect((await account()).payment_method ?? null).toBeNull()
      })

      /* ---------------------------------------------------------------- webhook */

      it("replaying a webhook changes nothing; a forged hash and a wrong tenant are rejected", async () => {
        const ch = await subscribePro()
        const eventsBefore = (await events()).length
        const ledgerBefore = (await ledger()).length
        const w = tap.webhook(ch)
        const replay = await handleTapWebhook(c(), w.headers, w.body, T0)
        expect(replay).toMatchObject({ result: "replayed" })
        await handleTapWebhook(c(), w.headers, w.body, T0)
        expect((await events()).length).toBe(eventsBefore)
        expect((await ledger()).length).toBe(ledgerBefore)
        expect(await invoices({ status: "paid" })).toHaveLength(1)

        await expect(handleTapWebhook(c(), { hashstring: "0".repeat(64) }, w.body, T0)).rejects.toMatchObject({ details: { reason: "invalid_signature" } })
        await expect(handleTapWebhook(c(), {}, w.body, T0)).rejects.toMatchObject({ details: { reason: "invalid_signature" } })

        // The payload claims another business than the invoice's.
        const other = await provisionTenant(c(), { handle: `sub-other-${Date.now()}`, name: "Other Shop", currency_code: "bhd" } as any)
        const forged = tap.webhook(ch, other.tenant.id)
        await expect(handleTapWebhook(c(), forged.headers, forged.body, T0)).rejects.toMatchObject({ code: "forbidden", details: { reason: "tenant_mismatch" } })
        // The re-read charge itself names another business.
        const swapped = tap.charges.get(ch.id)
        const original = swapped.metadata
        swapped.metadata = { ...original, tenant_id: other.tenant.id }
        const w2 = tap.webhook(swapped)
        await expect(handleTapWebhook(c(), w2.headers, { ...w2.body, metadata: original }, T0)).rejects.toMatchObject({ details: { reason: "tenant_mismatch" } })
        swapped.metadata = original
        // Nothing changed for either business.
        expect(await subscriptionView(c(), shop.tenant.id, T0)).toMatchObject({ plan: { code: "pro" }, status: "active" })
        expect((await billing().listBillingInvoices({ tenant_id: other.tenant.id }, { take: 10 })).filter((i: any) => i.status === "paid")).toHaveLength(0)
        expect(tapWebhookHashValid(w.body, w.headers.hashstring, KEY)).toBe(true)
      })

      /* ---------------------------------------------------------------- concurrency */

      it("concurrent change requests are serialized: one invoice, one hosted charge", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const results = await Promise.all([1, 2, 3, 4].map((i) => changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: `race-${i}`, now: T0 })))
        expect(results.every((r) => r.change.action === "purchase_started")).toBe(true)
        expect(new Set(results.map((r) => r.change.invoice_id)).size).toBe(1)
        expect((await invoices({ status: "open" }))).toHaveLength(1)
        expect(tap.calls.filter((x) => x.path === "/v2/charges")).toHaveLength(1)

        // Four simultaneous webhooks for the one paid charge: one payment, one ledger row.
        const ch = tap.pay((results[0].change.instruction as any).charge_id)
        const w = tap.webhook(ch)
        const hooks = await Promise.all([1, 2, 3, 4].map(() => handleTapWebhook(c(), w.headers, w.body, T0)))
        expect(hooks.filter((h: any) => h.result === "paid")).toHaveLength(1)
        expect(hooks.filter((h: any) => h.result === "replayed")).toHaveLength(3)
        expect((await ledger()).filter((l: any) => l.provider === "tap")).toHaveLength(1)
      })

      /* ---------------------------------------------------------------- proration */

      it("an upgrade charges the day-based difference on the saved card at once; a downgrade waits for the period end", async () => {
        await subscribePro()
        const v0 = await subscriptionView(c(), shop.tenant.id, T0)
        const end = new Date(v0.current_period_end!)
        const day = at(10)
        const up = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up", now: day })
        expect(up.change).toMatchObject({ action: "upgraded", effective: "now" })
        expect(up).toMatchObject({ plan: { code: "growth" }, status: "active" })
        expect(up.current_period_end).toBe(end.toISOString()) // same cycle: the period is kept
        const prorated = await invoices({ kind: "proration" })
        expect(prorated).toHaveLength(1)
        // (24.900 - 9.900) x remaining days / period days, plus 10% VAT
        const periodDays = Math.round((end.getTime() - T0.getTime()) / DAY)
        const remaining = Math.ceil((end.getTime() - day.getTime()) / DAY)
        const subtotal = Math.round((15 * remaining / periodDays) * 1000) / 1000
        expect(Number(prorated[0].subtotal)).toBeCloseTo(subtotal, 3)
        expect(prorated[0]).toMatchObject({ status: "paid", payment_method: "tap", fee_source: "estimated" })
        expect(tap.saved()).toHaveLength(1)
        expect(tap.saved()[0].amount).toBeCloseTo(Number(prorated[0].total), 3)

        // Replaying the upgrade request does not charge again.
        const again = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up", now: day })
        expect(again.change).toMatchObject({ replayed: true })
        expect(tap.saved()).toHaveLength(1)

        // Downgrade: scheduled, access and price unchanged until the period end; the renewal is then for the lower plan.
        const down = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "down", now: at(11) })
        expect(down.change).toMatchObject({ action: "scheduled", effective: "period_end" })
        expect(down).toMatchObject({ plan: { code: "growth" }, scheduled_change: { plan_code: "pro" } })
        await advanceSubscriptions(c(), end)
        expect((await subscriptionView(c(), shop.tenant.id, end))).toMatchObject({ plan: { code: "pro" }, status: "active" })
        const renewal = (await invoices({ kind: "renewal" }))[0]
        expect(renewal.total).toBe("9.900")
      })

      /* ---------------------------------------------------------------- cancel and data safety */

      it("cancel takes effect at the period end; the business falls back to Start and every row is still there", async () => {
        // A Start package that is stricter than the business's data, so the fall back is over every limit.
        await c().resolve(BUSINESS_MODULE).createPlans({
          code: "start", name: "Start", version: 2, status: "active", classification: "commercial", is_default: false,
          entitlements: { modules: { "commerce.physical": true }, features: {}, limits: { products: 1, staff: 1 } },
          prices: { bhd: { monthly: "0.000", yearly: "0.000" } }, offer: (await (c().resolve(BUSINESS_MODULE) as any).listPlans({ code: "start" }, { take: 1 }))[0].offer,
        })
        await subscribePro()
        invalidateModuleGate(shop.tenant.id)
        for (const t of ["A", "B", "C"]) expect((await run(owner(), "catalog.products.create", { title: t, variants: [{ title: "Default", price: 1 }] })).ok).toBe(true)
        expect(await countUsage(c(), shop.tenant.id, "products")).toBe(3)
        const productIds = ((await run(owner(), "catalog.products.search", {})).data?.products ?? []).map((p: any) => p.id).sort()
        expect(productIds).toHaveLength(3)

        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        const cancelled = await cancelSubscription(c(), shop.tenant.id, { key: "cancel", now: at(5) })
        expect(cancelled).toMatchObject({ plan: { code: "pro" }, status: "active", cancel_at_period_end: true, auto_renews: false })
        // Still on Pro until the period ends; the job does not charge a cancelled subscription.
        await advanceSubscriptions(c(), at(-1, end))
        expect(tap.saved()).toHaveLength(0)

        const lapsed = await advanceSubscriptions(c(), end)
        expect(lapsed.transitions).toEqual({ cancelled_at_period_end: 1 })
        expect(tap.saved()).toHaveLength(0)
        invalidateModuleGate(shop.tenant.id)
        expect(await subscriptionView(c(), shop.tenant.id, end)).toMatchObject({ plan: { code: "start", version: 2 }, status: "complimentary", cancel_at_period_end: false })
        const acc = await account()
        expect(acc.cancelled_at).toBeTruthy()

        // Nothing was deleted or soft-deleted: all three products are readable, new ones are refused by the existing limit.
        expect(await countUsage(c(), shop.tenant.id, "products")).toBe(3)
        const after = await run(owner(), "catalog.products.search", {})
        expect(after.ok).toBe(true)
        expect((after.data.products as any[]).map((p) => p.id).sort()).toEqual(productIds)
        const refused = await run(owner(), "catalog.products.create", { title: "D", variants: [{ title: "Default", price: 1 }] })
        expect(refused.ok).toBe(false)
        expect(refused.error.details).toMatchObject({ reason: "plan_limit_reached" })
        // The tenant itself and its history are intact, and the paid invoice is still on record.
        expect(await invoices({ status: "paid" })).toHaveLength(1)
      })

      /* ---------------------------------------------------------------- events and tenants */

      it("applySubscriptionEvent is idempotent and refuses an event that names a different business than its subscription", async () => {
        const ev = (id: string, tenant: string, sub: string) => ({ provider: "sandbox" as const, provider_event_id: id, tenant_id: tenant, provider_subscription_id: sub, type: "purchased" as const, plan_code: "pro", cycle: "monthly" as const, occurred_at: T0.toISOString() })
        const first = await applySubscriptionEvent(c(), ev("e1", shop.tenant.id, "sandbox:sub1"), { now: T0 })
        expect(first).toMatchObject({ outcome: "applied", replayed: false })
        const replay = await applySubscriptionEvent(c(), ev("e1", shop.tenant.id, "sandbox:sub1"), { now: T0 })
        expect(replay).toMatchObject({ replayed: true })
        expect((await events({ provider_event_id: "e1" }))).toHaveLength(1)

        const other = await provisionTenant(c(), { handle: `sub-other2-${Date.now()}`, name: "Other", currency_code: "bhd" } as any)
        await ensureAccount(c(), other.tenant.id)
        const hijack = await applySubscriptionEvent(c(), ev("e2", other.tenant.id, "sandbox:sub1"), { now: T0 })
        expect(hijack.outcome).toBe("refused")
        expect((await subscriptionView(c(), other.tenant.id, T0)).plan.code).not.toBe("pro")
        // An unknown business is ignored, not guessed.
        const ghost = await applySubscriptionEvent(c(), ev("e3", "ten_00000000000000000000000000", "sandbox:ghost"), { now: T0 })
        expect(ghost.outcome).not.toBe("applied")
      })

      /* ---------------------------------------------------------------- app API and capabilities */

      it("capabilities: owner changes and cancels with approval for AI, a manager only reads, another business is isolated", async () => {
        const got = await run(manager(), "subscription.get", {})
        expect(got.ok).toBe(true)
        expect(got.data).toMatchObject({ charging_live: false, available_providers: [{ id: "tap" }, { id: "sandbox" }, { id: "manual" }] })
        expect((got.data.available_providers as any[]).some((p) => p.id === "apple")).toBe(false)

        const denied = await run(manager(), "subscription.change", { plan_code: "pro", cycle: "monthly" })
        expect(denied.ok).toBe(false)
        expect(denied.error.code).toMatch(/forbidden/)

        const ok = await run(owner(), "subscription.change", { plan_code: "pro", cycle: "monthly" })
        expect(ok.ok).toBe(true)
        expect(ok.data.change).toMatchObject({ action: "trial_started" })

        // Enterprise cannot be self-selected; an unknown plan and a non-public plan are refused.
        const ent = await run(owner(), "subscription.change", { plan_code: "enterprise", cycle: "monthly" })
        expect(ent.error.details).toMatchObject({ reason: "contact_sales_required" })
        const nope = await run(owner(), "subscription.change", { plan_code: "does-not-exist", cycle: "monthly" })
        expect(nope.error.details).toMatchObject({ reason: "plan_not_found" })
        await c().resolve(BUSINESS_MODULE).createPlans({ code: "hidden-x", name: "Hidden", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: {}, limits: {} }, prices: { bhd: { monthly: "1.000", yearly: "10.000" } }, offer: { public: false } })
        const hidden = await run(owner(), "subscription.change", { plan_code: "hidden-x", cycle: "monthly" })
        expect(hidden.ok).toBe(false)

        // AI (MCP) only proposes: an approval request is created and the plan does not change.
        const ai = { type: "api_client" as const, id: "apic_it_sub", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } }
        const before = await subscriptionView(c(), shop.tenant.id)
        const proposal = await run(ai, "subscription.cancel", {}, shop.tenant.handle, undefined, "mcp")
        expect(proposal.ok).toBe(true)
        expect(proposal.data).toMatchObject({ preview: { will_do: "cancel_at_period_end", deletes_nothing: true } })
        expect(JSON.stringify(proposal.data)).toMatch(/Proposed only\. Nothing was recorded/)
        expect((await subscriptionView(c(), shop.tenant.id)).cancel_at_period_end).toBe(before.cancel_at_period_end)

        // Another business's owner can neither read nor change this business.
        const other = await provisionTenant(c(), { handle: `sub-other3-${Date.now()}`, name: "Other", currency_code: "bhd" } as any)
        const stranger = { type: "user" as const, id: "user_it_sub_stranger", scopes: "*" as const, platformAdmin: false, memberships: { [other.tenant.id]: "owner" as const } }
        for (const [cap, input] of [["subscription.get", {}], ["subscription.change", { plan_code: "pro", cycle: "monthly" }], ["subscription.cancel", {}]] as const) {
          const r = await run(stranger, cap, input, shop.tenant.handle)
          expect(r.ok).toBe(false)
        }
      })

      /* ---------------------------------------------------------------- B1: nothing is charged twice while one is pending */

      it("a pending renewal charge is read back, never charged again, and settles when Tap captures it", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.pending = true
        const r1 = await advanceSubscriptions(c(), end)
        expect(r1).toMatchObject({ charged: 0, charge_failed: 0 })
        expect(tap.saved()).toHaveLength(1)
        for (const t of [at(0, end), new Date(end.getTime() + 3_600_000), at(0.5, end), at(2, end), at(5, end)]) await advanceSubscriptions(c(), t)
        expect(tap.saved()).toHaveLength(1) // still one charge, one token
        expect(tap.calls.filter((x) => x.path === "/v2/tokens")).toHaveLength(1)
        expect((await invoices({ kind: "renewal" }))[0]).toMatchObject({ status: "open", attempts: 1 })
        tap.settle(tap.saved()[0].id, "CAPTURED")
        const done = await advanceSubscriptions(c(), at(5.1, end))
        expect(done.charged).toBe(1)
        expect(tap.saved()).toHaveLength(1)
        expect(await subscriptionView(c(), shop.tenant.id, at(5.1, end))).toMatchObject({ plan: { code: "pro" }, status: "active" })
        expect((await invoices({ kind: "renewal" }))[0]).toMatchObject({ status: "paid", payment_reference: tap.saved()[0].id })
      })

      it("a pending renewal charge that Tap then declines is counted once and retried on its day, not at once", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.pending = true
        await advanceSubscriptions(c(), end)
        tap.settle(tap.saved()[0].id, "DECLINED")
        tap.state.pending = false
        const r = await advanceSubscriptions(c(), at(0.2, end))
        expect(r.charge_failed).toBe(1)
        expect(tap.saved()).toHaveLength(1) // no immediate second attempt
        expect(await subscriptionView(c(), shop.tenant.id, at(0.2, end))).toMatchObject({ status: "past_due" })
        expect((await invoices({ kind: "renewal" }))[0]).toMatchObject({ attempts: 1 })
        await advanceSubscriptions(c(), at(0.5, end))
        expect(tap.saved()).toHaveLength(1)
        await advanceSubscriptions(c(), at(1.1, end)) // the retry day (relative to the first failure)
        expect(tap.saved()).toHaveLength(2)
        expect(await subscriptionView(c(), shop.tenant.id, at(1.1, end))).toMatchObject({ plan: { code: "pro" }, status: "active" })
      })

      it("an upgrade submitted twice while its charge is pending makes one charge and offers no hosted page", async () => {
        await subscribePro()
        tap.state.pending = true
        const day = at(10)
        const first = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up-a", now: day })
        expect(first.change).toMatchObject({ action: "payment_pending", effective: "requires_purchase" })
        expect(first.change.instruction).toBeUndefined()
        const [second, third] = await Promise.all([
          changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up-b", now: at(10.01) }),
          changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up-c", now: at(10.02) }),
        ])
        expect([second.change.action, third.change.action]).toEqual(["payment_pending", "payment_pending"])
        expect(tap.saved()).toHaveLength(1)
        expect(tap.calls.filter((x) => x.path === "/v2/charges" && x.body.customer_initiated === true)).toHaveLength(1) // only the first purchase's hosted charge
        expect(await subscriptionView(c(), shop.tenant.id, day)).toMatchObject({ plan: { code: "pro" } })
        // Another plan while the charge is pending is refused: the invoice is not voided under it.
        const other = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "yearly" }, { key: "up-d", now: at(10.03) }).catch((e) => e)
        expect(other?.details?.reason).toBe("payment_in_progress")
        expect(await invoices({ kind: "proration", status: "void" })).toHaveLength(0)
        // Tap captures it: the next request settles it and the plan changes, still with one charge.
        tap.settle(tap.saved()[0].id, "CAPTURED")
        const done = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "up-e", now: at(10.04) })
        expect(done.change).toMatchObject({ action: "upgraded" })
        expect(done.plan.code).toBe("growth")
        expect(tap.saved()).toHaveLength(1)
      })

      it("a capture that lands on an invoice already paid by another charge raises an alert and is refunded, not a silent 200", async () => {
        const first = await subscribePro()
        const [inv] = await invoices()
        // A second captured charge for the same invoice (a double payment).
        const dup: any = { ...first, id: "chg_dup1", reference: { ...first.reference, idempotent: "dup" } }
        tap.charges.set(dup.id, dup)
        const w = tap.webhook(dup)
        const r = await handleTapWebhook(c(), w.headers, w.body, T0)
        expect(r).toMatchObject({ result: "duplicate_payment", refund: "issued" })
        expect([...tap.refunds.values()]).toHaveLength(1)
        expect([...tap.refunds.values()][0]).toMatchObject({ charge_id: "chg_dup1", amount: 9.9, currency: "BHD" })
        const rows = await alerts("chg_dup1")
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ status: "failed", tenant_id: shop.tenant.id, capability: "billing.subscription.charge_not_applied" })
        // The first payment is untouched, a replay neither re-alerts nor refunds twice.
        await handleTapWebhook(c(), w.headers, w.body, T0)
        expect(await alerts("chg_dup1")).toHaveLength(1)
        expect([...tap.refunds.values()]).toHaveLength(1)
        expect((await invoices())[0]).toMatchObject({ id: inv.id, status: "paid", payment_reference: first.id })
        expect(await subscriptionView(c(), shop.tenant.id, T0)).toMatchObject({ plan: { code: "pro" }, status: "active" })
      })

      it("a late capture on a voided invoice is alerted and refunded; a refund Tap refuses is alerted too", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z", growth: "2026-01-01T00:00:00.000Z" } })
        const first = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "v1", now: T0 })
        const oldCharge = (first.change.instruction as any).charge_id
        // The customer abandons the page and picks another plan: the unpaid hosted invoice is voided.
        await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "v2", now: at(0.1) })
        expect(await invoices({ status: "void" })).toHaveLength(1)
        // ...then the first page is paid after all.
        const late = tap.pay(oldCharge)
        const w = tap.webhook(late)
        tap.state.refundDown = true
        const r1 = await handleTapWebhook(c(), w.headers, w.body, at(0.2))
        expect(r1).toMatchObject({ result: "invoice_not_open", refund: "failed" })
        expect(await alerts(oldCharge)).toHaveLength(1)
        expect(await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ idempotency_key: `sub-charge-refund-failed:${oldCharge}` }, { take: 5 })).toHaveLength(1)
        tap.state.refundDown = false
        const r2 = await handleTapWebhook(c(), w.headers, w.body, at(0.3)) // Tap redelivers: the refund is retried
        expect(r2).toMatchObject({ result: "invoice_not_open", refund: "issued" })
        expect([...tap.refunds.values()]).toHaveLength(1)
        expect((await subscriptionView(c(), shop.tenant.id, at(0.3))).plan.code).not.toBe("pro")
        // The invoice was never paid: the only paid row is the credit note that books the refunded stray charge (net zero on the ledger).
        expect(await invoices({ status: "paid", kind: ["initial", "renewal", "proration", "upgrade_new_period"] })).toHaveLength(0)
        expect(await invoices({ kind: "credit_note" })).toEqual([expect.objectContaining({ total: "-9.900", currency_code: "bhd" })])
      })

      it("a stale hosted invoice whose charge is captured is settled by the job, never voided", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "stale", now: T0 })
        tap.pay((r.change.instruction as any).charge_id) // paid, but the webhook never arrived
        const run1 = await advanceSubscriptions(c(), at(8))
        expect(run1.reconciled).toMatchObject({ settled: 1, voided: 0 })
        expect(await invoices({ status: "void" })).toHaveLength(0)
        expect((await subscriptionView(c(), shop.tenant.id, at(8))).plan.code).toBe("pro")
      })

      /* ---------------------------------------------------------------- N2, N4, O1, O2 */

      it("N2: an upgrade from past_due is a new purchase at the full price, never free, and replaces the unpaid renewal", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        tap.state.decline = true
        await advanceSubscriptions(c(), end)
        expect((await subscriptionView(c(), shop.tenant.id, end)).status).toBe("past_due")
        const day = at(2, end)
        const up = await changeSubscription(c(), shop.tenant.id, { plan_code: "growth", cycle: "monthly" }, { key: "pd-up", now: day })
        expect(up.plan.code).toBe("pro") // nothing applied before it is paid
        expect(up.change).toMatchObject({ action: "purchase_started", effective: "requires_purchase" })
        const purchase = (await invoices({ status: "open" })).filter((i: any) => i.kind !== "renewal")
        expect(purchase).toHaveLength(1)
        expect(purchase[0]).toMatchObject({ kind: "initial", total: "24.900" })
        expect(await invoices({ kind: "renewal", status: "void" })).toHaveLength(1)
        const ch = tap.pay((up.change.instruction as any).charge_id)
        const w = tap.webhook(ch)
        expect(await handleTapWebhook(c(), w.headers, w.body, day)).toMatchObject({ result: "paid" })
        const v = await subscriptionView(c(), shop.tenant.id, day)
        expect(v).toMatchObject({ plan: { code: "growth" }, status: "active", grace_ends_at: null })
        expect(v.current_period_start).toBe(day.toISOString())
      })

      it("N4: renewal invoices live in their own period namespace, so a legacy calendar-month invoice cannot block one", async () => {
        await subscribePro()
        const end = new Date((await subscriptionView(c(), shop.tenant.id, T0)).current_period_end!)
        const ym = end.toISOString().slice(0, 7)
        const legacy = await createInvoice(c(), shop.tenant.id, ym, "test", { force: true })
        expect(legacy.invoice.period).toBe(ym)
        const r = await advanceSubscriptions(c(), end)
        expect(r.charged).toBe(1)
        const renewal = await invoices({ kind: "renewal" })
        expect(renewal).toHaveLength(1)
        expect(renewal[0]).toMatchObject({ period: `${ym}-r`, status: "paid" })
        expect((await invoices({ period: ym }))[0]).toMatchObject({ id: legacy.invoice.id, status: "draft" })
      })

      it("O1: a malformed charge id never reaches Tap, from the webhook or anywhere else", async () => {
        const body: any = { id: "chg_1/../../v2/refunds", amount: 1, currency: "BHD", status: "CAPTURED", transaction: { created: "1" } }
        const hashstring = crypto.createHmac("sha256", KEY).update(tapHashString(body)).digest("hex")
        const before = tap.calls.length
        await expect(handleTapWebhook(c(), { hashstring }, body, T0)).rejects.toMatchObject({ details: { reason: "invalid_charge_id" } })
        expect(tap.calls.length).toBe(before)
      })

      it("O2: return_url must be a Sedra address", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        for (const bad of ["https://evil.example/pay", "http://sedra.one/x", "https://sedra.one.evil.example/x", "https://notsedra.one/x", "https://user:pw@sedra.one/x"]) {
          const e = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", return_url: bad }, { key: `ru-${bad}`, now: T0 }).catch((x) => x)
          expect(e?.details?.reason).toBe("invalid_return_url")
        }
        expect(tap.calls).toHaveLength(0)
        const ok = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", return_url: "https://app.sedra.one/billing/done" }, { key: "ru-ok", now: T0 })
        expect(ok.change.action).toBe("purchase_started")
        expect(tap.calls.find((x) => x.path === "/v2/charges")!.body.redirect.url).toBe("https://app.sedra.one/billing/done")
      })

      /* ---------------------------------------------------------------- B2: the sandbox after the guard flips */

      it("B2: once charging is live the sandbox is not selectable, not listed, and not a default; unavailable providers are refused", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        setChargingLiveOverrideForTests(true)
        const view = await subscriptionView(c(), shop.tenant.id, T0)
        expect(view.charging_live).toBe(true)
        expect(view.available_providers.find((p: any) => p.id === "sandbox")).toMatchObject({ available: false })
        for (const provider of ["sandbox", "apple", "manual"] as const) {
          const e = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", provider }, { key: `live-${provider}`, now: T0 }).catch((x) => x)
          expect(e?.details?.reason).toBe("provider_not_available")
        }
        const ev = await applySubscriptionEvent(c(), { provider: "sandbox", provider_event_id: "sb-live", tenant_id: shop.tenant.id, provider_subscription_id: "sandbox:x", type: "purchased", plan_code: "pro", cycle: "monthly", occurred_at: T0.toISOString() }, { now: T0 }).catch((x) => x)
        expect(ev?.details?.reason).toBe("provider_not_available")
        expect((await subscriptionView(c(), shop.tenant.id, T0)).plan.code).not.toBe("pro")
        // The default is Tap (still sandbox mode here), never the sandbox provider.
        const r = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "live-default", now: T0 })
        expect(r.change.action).toBe("purchase_started")
        // Without a usable Tap there is no default at all: nothing falls back to the sandbox.
        delete process.env.SEDRA_BILLING_TAP_MODE
        try {
          const e = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly" }, { key: "live-none", now: T0 }).catch((x) => x)
          expect(e?.details?.reason).toBeDefined()
          expect((await subscriptionView(c(), shop.tenant.id, T0)).plan.code).not.toBe("pro")
        } finally { process.env.SEDRA_BILLING_TAP_MODE = "sandbox" }
      })

      it("B2: when the guard flips, sandbox subscriptions end at their period end on Start with no data removed; Tap-paid businesses are untouched", async () => {
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        const sb = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", provider: "sandbox" }, { key: "sb", now: T0 })
        expect(sb).toMatchObject({ plan: { code: "pro" }, status: "active", provider: "sandbox" })
        expect((await run(owner(), "catalog.products.create", { title: "Keep me", variants: [{ title: "Default", price: 1 }] })).ok).toBe(true)
        const end = new Date(sb.current_period_end!)

        const paidShop = await provisionTenant(c(), { handle: `sub-paid-${Date.now()}`, name: "Paid", currency_code: "bhd" } as any)
        const keep = shop; shop = paidShop
        await ensureAccount(c(), paidShop.tenant.id)
        await subscribePro()
        shop = keep

        // While charging is off a sandbox subscription still renews in sandbox.
        expect((await advanceSubscriptions(c(), end)).transitions).toMatchObject({ sandbox_renewed: 1 })
        setChargingLiveOverrideForTests(true)
        const end2 = new Date((await subscriptionView(c(), shop.tenant.id, end)).current_period_end!)
        expect((await advanceSubscriptions(c(), at(-1, end2))).transitions.sandbox_ended).toBeUndefined() // before the period end nothing changes
        expect((await subscriptionView(c(), shop.tenant.id, at(-1, end2))).plan.code).toBe("pro")
        const flipped = await advanceSubscriptions(c(), end2)
        expect(flipped.transitions.sandbox_ended).toBe(1)
        expect(await subscriptionView(c(), shop.tenant.id, end2)).toMatchObject({ plan: { code: "start" }, status: "complimentary" })
        expect(await countUsage(c(), shop.tenant.id, "products")).toBe(1) // nothing deleted
        expect((await run(owner(), "catalog.products.search", {})).ok).toBe(true)
        // The business that paid through Tap is not touched by the flip.
        expect((await subscriptionView(c(), paidShop.tenant.id, end2)).plan.code).toBe("pro")
        expect((await subscriptionView(c(), paidShop.tenant.id, end2)).provider).toBe("tap")
      })

      /* ---------------------------------------------------------------- the charging guard */

      it("keeps production charging off: live Tap, Apple production and manual paths are refused before anything changes", async () => {
        expect(SUBSCRIPTION_CHARGING_LIVE).toBe(false)
        const reason = (e: any) => e?.details?.reason
        const a = await account()
        await billing().updateBillingAccounts({ id: a.id, trials_used: { pro: "2026-01-01T00:00:00.000Z" } })
        for (const provider of ["apple", "manual"] as const) {
          const e = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", provider }, { key: `g-${provider}`, now: T0 }).catch((x) => x)
          expect(reason(e)).toBe("subscription_charging_not_enabled")
        }
        // Live mode refuses even with a live key present.
        process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "b".repeat(24)
        try {
          const e = await changeSubscription(c(), shop.tenant.id, { plan_code: "pro", cycle: "monthly", provider: "tap" }, { key: "g-tap", now: T0 }).catch((x) => x)
          expect(reason(e)).toBe("subscription_charging_not_enabled")
          const hook = await handleTapWebhook(c(), { hashstring: "x" }, { id: "chg_x" }, T0).catch((x) => x)
          expect(reason(hook)).toBe("subscription_charging_not_enabled")
        } finally {
          process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY
        }
        // A live-flagged event is refused as well, and nothing was recorded or charged.
        const live = await applySubscriptionEvent(c(), { provider: "apple", provider_event_id: "live-1", tenant_id: shop.tenant.id, provider_subscription_id: "apple:1", type: "purchased", plan_code: "pro", cycle: "monthly", occurred_at: T0.toISOString(), live: true } as any, { now: T0 }).catch((x) => x)
        expect(reason(live)).toBe("subscription_charging_not_enabled")
        expect(await events({ provider_event_id: "live-1" })).toHaveLength(0)
        expect(tap.calls).toHaveLength(0)
        expect(await invoices({ status: "paid" })).toHaveLength(0)
        expect((await subscriptionView(c(), shop.tenant.id, T0)).plan.code).not.toBe("pro")
      })
    })
  },
})
