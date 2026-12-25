import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow, createStockLocationsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned } from "../../src/lib/foulad/erp/emit"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { ERP_MODULE } from "../../src/modules/erp"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(480 * 1000)

/**
 * A return received in parts (#423): Medusa sets `received_at` only when EVERY unit has arrived, so each confirmed receipt must credit exactly
 * what arrived, the remainder must credit only the remainder, and the sweep must recover a missed receipt. Real PostgreSQL, real HTTP,
 * SYNTHETIC businesses and orders only.
 */
// In-process event bus: with Redis, every test server on the machine shares one `events-queue`, and another one can take this test's
// order.return_received job (the subscriber then never runs here). The subscriber under test is the real one either way.
process.env.REDIS_URL = ""

const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("partial return receipt (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const cust: Record<string, { id: string; token: string }> = {}
      let adminToken = ""
      let merchantToken = "" // a merchant user (owner of business A) who is NOT a platform administrator
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const bearer = (tok?: string) => (tok ? { authorization: `Bearer ${tok}` } : {})
      const store = (pk: string, tok?: string) => ({ headers: { "x-publishable-api-key": pk, ...bearer(tok) }, validateStatus: () => true }) as any
      const admin = (tok?: string) => ({ headers: bearer(tok), validateStatus: () => true }) as any
      const dec = (v: unknown) => Math.round(Number(v) * 1000)

      const makeCustomer = async (key: string) => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `srp-${key}-${Date.now()}@example.com`, first_name: key, has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        const token = generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any)
        return { id: cu.id as string, token }
      }

      /** A placed order of `customerId` in the business's sales channel with one line of 2 units that is delivered (so it is returnable). */
      const order = async (tenant: any, customerId: string | null, qty = 2) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "sr@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: qty, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = (n: number) => JSON.stringify({ value: String(n), precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = ?, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = ?, raw_shipped_quantity = ?::jsonb, delivered_quantity = ?, raw_delivered_quantity = ?::jsonb where item_id = ?`, [qty, raw(qty), qty, raw(qty), qty, raw(qty), o.items[0].id])
        // The invoice is posted when the order is placed, before any return (22.000 for two units).
        await emitOrderInvoiced(c(), o.id, null, ON)
        return { id: o.id as string, item: o.items[0].id as string }
      }
      const retBody = (o: { id: string; item: string }, tenantKey: string, extra: any = {}) => ({ order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t[tenantKey].return_option_id }, ...extra })

      beforeAll(async () => {
        setRootContainer(c())
        process.env.SEDRA_DISABLE_ERP_SYNC = "1" // the subscribers stay quiet so each test drives the emitter and the sweep itself (ON); one test turns them on
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `store-part-${h}`, name: `store-part-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
          // A RETURN shipping option for the business (provisioning creates delivery options only), on the business's own service zone and profile.
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`store-part-${h}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: `Return ${h}`, price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: `store-part-return-${h}` }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t[h].region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
          })
          t[h].return_option_id = (result as any)[0].id
        }
        cust.a1 = await makeCustomer("a1")
        cust.a2 = await makeCustomer("a2")
        cust.b1 = await makeCustomer("b1")

        const userSvc = c().resolve(Modules.USER)
        const [pa] = await userSvc.createUsers([{ email: `srp-admin-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: pa.id })
        const [mu] = await userSvc.createUsers([{ email: `srp-merchant-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: t.a.tenant.id, actor_type: "user", actor_id: mu.id, role: "owner" }])
        const userToken = (id: string) => generateJwtToken({ actor_id: id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: id } }, { secret: secret(), expiresIn: "2h" } as any)
        adminToken = userToken(pa.id)
        merchantToken = userToken(mu.id)
      })

      /** A storefront-requested return of `qty` units of a fresh 2-or-more unit order. */
      const requested = async (qty = 2) => {
        const o = await order(t.a, cust.a1.id, qty)
        const r = await api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: qty }], return_shipping: { option_id: t.a.return_option_id } }, store(t.a.publishable_key, cust.a1.token))
        expect(r.status).toBe(200)
        const { rows: [ret] } = await pg().raw(`select id from "return" where order_id = ? and deleted_at is null`, [o.id])
        return { o, returnId: ret.id as string }
      }
      /** The merchant confirms that `quantity` more units arrived. */
      const receive = async (returnId: string, item: string, quantity: number) => {
        for (const [path, body] of [[`receive`, {}], [`receive-items`, { items: [{ id: item, quantity }] }], [`receive/confirm`, {}]] as Array<[string, any]>) {
          const r = await api.post(`/admin/returns/${returnId}/${path}`, body, admin(adminToken))
          expect([path, r.status, r.data?.message]).toEqual([path, 200, undefined])
        }
      }
      const rows = async (returnId: string) =>
        (await pg().raw(`select event_id, status, payload from foulad_erp_outbox where deleted_at is null and type = 'order.returned' and source_id = ? order by event_id`, [returnId])).rows as any[]
      const credited = async (returnId: string) => (await rows(returnId)).flatMap((r) => r.payload.lines ?? []).reduce((s: number, l: any) => s + Number(l.qty), 0)
      const emit = (o: { id: string }, returnId: string) => emitOrderReturned(c(), o.id, returnId, null, ON)
      const sweep = () => sweepMissingFacts(c(), { env: ON, skipMaster: true })
      const HELD = "credit_exceeds_invoice"
      const RELEASE = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD}:order.returned` } as NodeJS.ProcessEnv
      const held = async (returnId: string) =>
        (await pg().raw(`select event_id, status, last_error_reason, payload from foulad_erp_outbox where deleted_at is null and type = 'order.returned' and source_id = ? and status = 'held' order by event_id`, [returnId])).rows as any[]
      /** A credit over the posted total is recorded as a held, visible row with the units it stands for; it is never delivered. */
      const expectHeld = async (returnId: string, qty: number) => {
        const h = await held(returnId)
        expect(h.map((r) => [r.status, r.last_error_reason])).toEqual([["held", HELD]])
        expect(h[0].payload.lines.reduce((s: number, l: any) => s + Number(l.qty), 0)).toBe(qty)
        return h[0]
      }
      const release = (input: any = {}) => releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: [HELD], env: RELEASE, dryRun: true, ...input })
      const standaloneRefund = async (orderId: string, amount: string) => {
        const id = `ref_sa_${orderId}`.slice(0, 80) + ":refunded"
        await (c().resolve(ERP_MODULE) as any).createErpOutboxEvents({
          event_id: id, tenant_id: t.a.tenant.id, erp_business_id: "biz_x", type: "payment.refunded", source_id: "ref_sa",
          payload: { type: "payment.refunded", order_id: orderId, amount, invoice_ref: "x" }, actor_type: "system", status: "applied", attempts: 0, next_attempt_at: new Date(), depends_on: [],
        })
        return id
      }
      /** Replaying the emitter and the sweep adds no row and changes none. */
      const expectReplaySafe = async (o: { id: string }, returnId: string) => {
        const before = await rows(returnId)
        for (let i = 0; i < 3; i++) expect((await emit(o, returnId)).status).toBe("exists")
        await sweep()
        await sweep()
        expect(await rows(returnId)).toEqual(before)
      }
      const row = async (returnId: string) => (await pg().raw(`select status, received_at from "return" where id = ?`, [returnId])).rows[0]

      it("1 of 2 received credits 1 (received_at stays null), the remainder credits 1 more under its own id, replays add nothing", async () => {
        const { o, returnId } = await requested()
        expect(await emit(o, returnId)).toEqual({ status: "skipped", reason: "return_not_received" })
        await receive(returnId, o.item, 1)
        expect(await row(returnId)).toMatchObject({ status: "partially_received", received_at: null })
        expect((await emit(o, returnId)).status).toBe("created")
        expect(await credited(returnId)).toBe(1)
        for (let i = 0; i < 3; i++) expect((await emit(o, returnId)).status).toBe("exists")
        await sweep()
        expect(await credited(returnId)).toBe(1)
        await receive(returnId, o.item, 1)
        expect((await emit(o, returnId)).status).toBe("created")
        for (let i = 0; i < 3; i++) expect((await emit(o, returnId)).status).toBe("exists")
        await sweep()
        const all = await rows(returnId)
        expect(all.map((r) => r.event_id)).toEqual([`ret_${returnId}:returned`, `ret_${returnId}:returned:2`])
        expect(all.map((r) => r.payload.lines.map((l: any) => l.qty))).toEqual([[1], [1]])
      })

      it("through the real subscriber: each confirmed receipt raises order.return_received and is credited once", async () => {
        const { o, returnId } = await requested()
        const until = async (n: number) => { for (let i = 0; i < 100 && (await credited(returnId)) < n; i++) await new Promise((r) => setTimeout(r, 100)) }
        process.env.SEDRA_DISABLE_ERP_SYNC = ""
        try {
          await receive(returnId, o.item, 1)
          await until(1)
          expect(await credited(returnId)).toBe(1)
          await receive(returnId, o.item, 1)
          await until(2)
          expect(await credited(returnId)).toBe(2)
          expect((await rows(returnId)).map((r) => r.event_id)).toEqual([`ret_${returnId}:returned`, `ret_${returnId}:returned:2`])
        } finally { process.env.SEDRA_DISABLE_ERP_SYNC = "1" }
      })

      it("the sweep recovers a partial receipt that no subscriber delivered, then the remainder, never twice", async () => {
        const { o, returnId } = await requested()
        await receive(returnId, o.item, 1)
        await sweep()
        expect(await credited(returnId)).toBe(1)
        await sweep()
        expect(await credited(returnId)).toBe(1)
        await receive(returnId, o.item, 1)
        await sweep()
        await sweep()
        expect(await credited(returnId)).toBe(2)
        expect(await rows(returnId)).toHaveLength(2)
      })

      it("two receipts handled late by concurrent emitters and the sweep credit the total exactly once", async () => {
        for (let k = 0; k < 3; k++) {
          const { o, returnId } = await requested(3)
          await receive(returnId, o.item, 1)
          await receive(returnId, o.item, 1)
          expect(await rows(returnId)).toHaveLength(0)
          await Promise.all([emit(o, returnId), emit(o, returnId), emit(o, returnId), sweep()])
          expect(await credited(returnId)).toBe(2)
          await receive(returnId, o.item, 1)
          await Promise.all([emit(o, returnId), emit(o, returnId), sweep()])
          expect(await credited(returnId)).toBe(3)
          expect(await rows(returnId)).toHaveLength(2)
        }
      })

      it("a later receipt of an invoice already fully credited (standalone refund) records nothing", async () => {
        const { o, returnId } = await requested()
        await standaloneRefund(o.id, "11.000")
        await receive(returnId, o.item, 1)
        expect((await emit(o, returnId)).status).toBe("created")
        await receive(returnId, o.item, 1)
        expect(await emit(o, returnId)).toEqual({ status: "skipped", reason: "credit_exceeds_invoice" })
        await sweep()
        expect(await credited(returnId)).toBe(1)
      })

      it("an invoice already fully credited still leaves a return record for every receipt, with no money, and credits it if that refund fails", async () => {
        const { o, returnId } = await requested()
        const refundId = await standaloneRefund(o.id, "22.000")
        const records = async () => (await rows(returnId)).map((r) => [r.status, r.event_id])
        const units = async () => (await pg().raw(`select meta->'return_lines' as lines from foulad_erp_outbox where source_id = ? and status = 'skipped' and last_error_reason = ? and deleted_at is null order by event_id`, [returnId, HELD])).rows.map((r: any) => r.lines.reduce((s: number, l: any) => s + Number(l.qty), 0))
        await receive(returnId, o.item, 1)
        expect(await emit(o, returnId)).toEqual({ status: "skipped", reason: HELD })
        expect(await units()).toEqual([1])
        await receive(returnId, o.item, 1)
        expect(await emit(o, returnId)).toEqual({ status: "skipped", reason: HELD })
        expect(await units()).toEqual([1, 1])
        await Promise.all([emit(o, returnId), emit(o, returnId), sweep()])
        await sweep()
        expect(await records()).toEqual([["skipped", `ret_${returnId}:returned`], ["skipped", `ret_${returnId}:returned:2`]])
        expect(await credited(returnId)).toBe(0)

        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent' where event_id = ?`, [refundId])
        await sweep()
        await sweep()
        expect((await emit(o, returnId)).status).toBe("exists")
        expect(await credited(returnId)).toBe(2)
        expect((await rows(returnId)).map((r) => r.status)).toEqual(["skipped", "skipped", "pending"])
      })

      it("a later receipt over the invoice total (part is still creditable) is held, not lost; released only once it fits", async () => {
        const { o, returnId } = await requested()
        const refundId = await standaloneRefund(o.id, "5.000")
        await receive(returnId, o.item, 1)
        expect((await emit(o, returnId)).status).toBe("created")
        await receive(returnId, o.item, 1)
        expect((await emit(o, returnId)).status).toBe("created")
        const h = await expectHeld(returnId, 1)
        await expectReplaySafe(o, returnId)
        expect(await rows(returnId)).toHaveLength(2)

        // Still over: the release re-checks the invoice total and refuses, the row stays as stored.
        const blocked = await release()
        expect(blocked.event_ids).toEqual([])
        expect(blocked.blocked.map((x) => [x.event_id, x.detail])).toEqual([[h.event_id, "revalidate:credit_exceeds_outstanding:11.000>6.000"]])
        // Fail-closed: without the allowlist entry nothing is released.
        await expect(release({ env: ON })).rejects.toThrow(/switched off/)

        // The standalone refund is refused by the ledger: the held credit now fits and a person releases it.
        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent' where event_id = ?`, [refundId])
        const preview = await release()
        expect(preview.event_ids).toEqual([h.event_id])
        const done = await release({ dryRun: false, eventIds: preview.event_ids, digest: preview.digest })
        expect(done.released).toBe(1)
        expect((await rows(returnId)).find((r) => r.event_id === h.event_id)).toMatchObject({ status: "pending", payload: h.payload })
        await expectReplaySafe(o, returnId)
      })

      it("after a full receipt the cap still values the returned units: a standalone refund plus the whole return is held", async () => {
        const { o, returnId } = await requested()
        await standaloneRefund(o.id, "0.500")
        await receive(returnId, o.item, 2)
        expect((await emit(o, returnId)).status).toBe("created")
        await expectHeld(returnId, 2)
        await expectReplaySafe(o, returnId)
        expect(await rows(returnId)).toHaveLength(1)
        expect((await release()).event_ids).toEqual([])
      })

      /** Three lines of 0.335 at 10%: the invoice rounds the summed tax (1.106), line by line the tax rounds up each time (1.107). */
      const threeSmallLines = async () => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.a.region_id, sales_channel_id: t.a.sales_channel_id, currency_code: "bhd", status: "pending", email: "sr@example.com", customer_id: cust.a1.id, items: [1, 2, 3].map((n) => ({ title: `Small ${n}`, quantity: 1, unit_price: 0.335, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] })) } as any })
        const o: any = result
        const one = JSON.stringify({ value: "1", precision: 20 })
        const items = o.items.map((i: any) => i.id as string)
        for (const id of items) await pg().raw(`update order_item set fulfilled_quantity = 1, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 1, raw_shipped_quantity = ?::jsonb, delivered_quantity = 1, raw_delivered_quantity = ?::jsonb where item_id = ?`, [one, one, one, id])
        await emitOrderInvoiced(c(), o.id, null, ON)
        const invoiced = (await pg().raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where event_id = ?`, [`ord_${o.id}:invoiced`])).rows[0]
        expect(Number(invoiced.total)).toBe(1.106)
        const r = await api.post("/store/returns", { order_id: o.id, items: items.map((id: string) => ({ id, quantity: 1 })), return_shipping: { option_id: t.a.return_option_id } }, store(t.a.publishable_key, cust.a1.token))
        expect(r.status).toBe(200)
        const { rows: [ret] } = await pg().raw(`select id from "return" where order_id = ? and deleted_at is null`, [o.id])
        return { o: { id: o.id as string }, items: items as string[], returnId: ret.id as string }
      }
      const receiveLines = async (returnId: string, ids: string[]) => {
        for (const [path, body] of [[`receive`, {}], [`receive-items`, { items: ids.map((id) => ({ id, quantity: 1 })) }], [`receive/confirm`, {}]] as Array<[string, any]>) {
          expect((await api.post(`/admin/returns/${returnId}/${path}`, body, admin(adminToken))).status).toBe(200)
        }
      }

      it("rounding: a full return is compared on the invoice's own rounding (summed tax), so it is credited, not held", async () => {
        const { o, items, returnId } = await threeSmallLines()
        await receiveLines(returnId, items)
        expect((await emit(o, returnId)).status).toBe("created")
        expect(await credited(returnId)).toBe(3)
      })

      it("rounding: no tolerance above the posted invoice; the credit note that rounds past it is held, visible and never released over it", async () => {
        const refunded = await threeSmallLines()
        await standaloneRefund(refunded.o.id, "0.001")
        await receiveLines(refunded.returnId, refunded.items)
        expect((await emit(refunded.o, refunded.returnId)).status).toBe("created")
        await expectHeld(refunded.returnId, 3)
        // Three credit notes of 0.369 each would be 1.107 against 1.106: the third is held.
        const parts = await threeSmallLines()
        for (const [n, id] of parts.items.entries()) {
          await receiveLines(parts.returnId, [id])
          expect((await emit(parts.o, parts.returnId)).status).toBe("created")
          expect(await held(parts.returnId)).toHaveLength(n < 2 ? 0 : 1)
        }
        const h = await expectHeld(parts.returnId, 1)
        expect((await rows(parts.returnId)).map((r) => r.status)).toEqual(["pending", "pending", "held"])
        await expectReplaySafe(parts.o, parts.returnId)
        const preview = await release()
        expect(preview.event_ids).toEqual([])
        expect(preview.blocked.find((x) => x.event_id === h.event_id)?.detail).toBe("revalidate:credit_exceeds_outstanding:0.369>0.368")
      })

      it("a cancellation emitted between a receipt and its credit note leaves exactly that note: never a fils over the invoice", async () => {
        const vat = [{ code: "VAT", rate: 10, description: "VAT 10%" }]
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.a.region_id, sales_channel_id: t.a.sales_channel_id, currency_code: "bhd", status: "pending", email: "sr@example.com", items: [{ title: "Widget", quantity: 2, unit_price: 4.995, tax_lines: vat }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: vat }] } as any })
        const o: any = result
        await emitOrderInvoiced(c(), o.id, null, ON) // 11.539
        await (c().resolve(ERP_MODULE) as any).createErpOutboxEvents({
          event_id: `ref_cap_${o.id}:refunded`.slice(0, 90), tenant_id: t.a.tenant.id, erp_business_id: "biz_x", type: "payment.refunded", source_id: "ref_cap",
          payload: { type: "payment.refunded", order_id: o.id, amount: "2.000", invoice_ref: "x", tax_lines: [{ sku: o.items[0].id, rate: "10.00", taxable_amount: "1.818", tax_amount: "0.182" }] },
          actor_type: "system", status: "applied", attempts: 0, next_attempt_at: new Date(), depends_on: [],
        })
        const orders: any = c().resolve(Modules.ORDER)
        await orders.registerFulfillment({ order_id: o.id, items: [{ id: o.items[0].id, quantity: 2 }] })
        const ret = await orders.createReturn({ order_id: o.id, items: [{ id: o.items[0].id, quantity: 1 }] })
        await orders.receiveReturn({ return_id: ret.id, items: [{ id: o.items[0].id, quantity: 1 }] })
        const cancel: any = await emitOrderCancelled(c(), o.id, null, ON)
        expect(cancel.row.payload.credit_amount).toBe("4.044") // 11.539 - 2.000 - the note's 5.495
        expect((await emit(o, ret.id)).status).toBe("created")
        expect((await rows(ret.id)).map((r) => r.status)).toEqual(["pending"])
      })

      it("another business's order id cannot be used to emit a return", async () => {
        const { returnId } = await requested()
        const other = await order(t.b, cust.b1.id)
        expect(await emit(other, returnId)).toEqual({ status: "skipped", reason: "return_not_found" })
        expect(await rows(returnId)).toHaveLength(0)
      })

      it("a return option on a vending machine location is refused on the public route and nothing changes", async () => {
        const o = await order(t.a, cust.a1.id)
        const svc: any = c().resolve(Modules.STOCK_LOCATION)
        const loc = await svc.retrieveStockLocation(t.a.stock_location_id)
        await svc.updateStockLocations(loc.id, { metadata: { ...(loc.metadata ?? {}), kind: "vending_machine" } })
        try {
          const r = await api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t.a.return_option_id } }, store(t.a.publishable_key, cust.a1.token))
          expect([r.status, r.data?.error?.details?.reason]).toEqual([400, "return_shipping_option_unavailable"])
          expect((await pg().raw(`select count(*)::int as n from "return" where order_id = ?`, [o.id])).rows[0].n).toBe(0)
        } finally { await svc.updateStockLocations(loc.id, { metadata: loc.metadata ?? {} }) }
      })
    })
  },
})
