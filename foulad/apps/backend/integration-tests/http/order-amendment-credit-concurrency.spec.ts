import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import jwt from "jsonwebtoken"
import knex from "knex"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { OFFLINE_PROVIDER_ID, recordPayment } from "../../src/lib/foulad/offline-payments"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { erpSyncStatus } from "../../src/lib/foulad/erp/outbox"
import { loadSlimRows } from "../../src/lib/foulad/erp/recovery"
import { buildRecoveryReport } from "../../src/lib/foulad/erp/recovery-classify"
import { HELD_NOT_DEPLOYED } from "../../src/lib/foulad/erp/external-refund-event"
import { ERP_MODULE } from "../../src/modules/erp"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { DEVICE_MODULE } from "../../src/modules/device"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { confirmDispensed, reportDispenseFailure } from "../../src/lib/foulad/devices"

jest.setTimeout(Number(process.env.SEDRA_AMEND_TIMEOUT_S ?? 900) * 1000)

/**
 * Order amendments against credits, on real PostgreSQL, SYNTHETIC businesses and orders only (no provider is contacted, nothing is delivered).
 * docs/contracts/order-credit-lock.md, "Order amendments".
 *
 * An order is invoiced (11.000 BHD: 10.000 net + 10% VAT, recorded in the order.invoiced row), then AMENDED through Medusa's real Admin API
 * (order edit: quantity 1 to 2, total 22.000; return request and receipt), while credits of the same order (payment.refunded, order.returned,
 * order.cancelled amount-aware, the release of a held event) are emitted at the same time. The invariant asserted from the stored rows, in every
 * interleaving: the credits the ERP would be asked to issue never exceed the RECORDED invoice total (read from the order.invoiced row, never
 * from the order, which the amendment changes).
 *
 * The guards are proven separately and deterministically: a lock held on its own connection (the advisory key written out literally here, not
 * through the helper) must stop each guarded path from writing anything until it is released, and a wait over the bound must end in the
 * retryable 409 refund_in_progress with nothing changed.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "" } as NodeJS.ProcessEnv
const RUNS = Number(process.env.SEDRA_AMEND_RUNS ?? 5)
const dec = (v: unknown) => Math.round(Number(v) * 1000)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const UNIT = 11000   // one widget, fils: 10.000 net + 10% VAT

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("order amendments vs credits (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let n = 0
      let H: any

      // refund_in_progress (a wait that ended) changed nothing and is retryable: retried, never counted as an outcome.
      const settle = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let i = 0; ; i++) {
          try { return await fn() } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 10) continue; throw e }
        }
      }
      /** An Admin API call (the real Medusa route, through Sedra's middlewares); a refund_in_progress answer is retried. */
      const call = async (method: "post" | "delete", url: string, body: any = {}) => {
        for (let i = 0; ; i++) {
          const r: any = await (method === "delete" ? api.delete(url, H) : (api as any).post(url, body, H))
          if (r.status === 409 && r.data?.error?.details?.reason === "refund_in_progress" && i < 10) continue
          return r
        }
      }
      const raw = async (method: "post" | "delete", url: string, body: any = {}) => (method === "delete" ? api.delete(url, H) : (api as any).post(url, body, H)) as Promise<any>

      const order = async (tenant: any, qty = 1) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: qty, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        return result as any
      }
      const itemOf = async (orderId: string) => (await pg().raw(`select id from order_line_item where id in (select item_id from order_item where order_id = ?) limit 1`, [orderId])).rows[0].id as string
      const pay = async (orderId: string, id: string, providerId: string, amount: number, captured = true) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const rawAmount = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, rawAmount, providerId, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, '{}', ?, ?, ${captured ? "now()" : "null"}, now(), now())`, [id, amount, rawAmount, providerId, pc.id, `payses_${id}`])
        if (captured) await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, rawAmount, id])
        return pc.id as string
      }
      const refundRow = (id: string, paymentId: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])

      const rows = async (tenant: any, orderId: string, sourceIds: string[] = []) =>
        (await pg().raw(`select event_id, type, status, last_error_reason, attempts, next_attempt_at, payload, md5(payload::text) as md5 from foulad_erp_outbox where tenant_id = ? and (payload->>'order_id' = ? or source_id = any(?)) and deleted_at is null order by event_id`, [tenant.tenant.id, orderId, sourceIds])).rows as any[]
      // The held record of an uncredited cancellation remainder carries no credit and is never sent (asserted where it is created).
      const live = (r: any) => !["failed_permanent", "skipped"].includes(r.status) && r.last_error_reason !== "cancel_remainder_uncredited"
      /** The invoice total as it was POSTED (the order.invoiced row), in fils. Never the order, which an amendment changes. */
      const posted = async (tenant: any, orderId: string) => dec((await pg().raw(`select meta->'core'->>'expected_invoice_total' as v from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null`, [tenant.tenant.id, `ord_${orderId}:invoiced`])).rows[0]?.v)
      /** What the ERP would credit against the invoice: standalone refunds (invoice_ref), returns (qty of the unit price), a cancellation (its credit_amount, or the whole invoice). */
      const credited = (rs: any[], invoice: number) =>
        rs.filter((r) => r.type === "payment.refunded" && live(r) && r.payload?.invoice_ref).reduce((s, r) => s + dec(r.payload.amount), 0)
        + rs.filter((r) => r.type === "order.returned" && live(r)).reduce((s, r) => s + (r.payload?.lines ?? []).reduce((q: number, l: any) => q + Number(l.qty) * UNIT, 0), 0)
        + rs.filter((r) => r.type === "order.cancelled" && live(r)).reduce((s, r) => s + (r.payload?.credit_amount !== undefined ? dec(r.payload.credit_amount) : invoice), 0)
      const md5s = (rs: any[]) => Object.fromEntries(rs.map((r) => [r.event_id, r.md5]))
      const outboxCount = async (tenant: any) => Number((await pg().raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ?`, [tenant.tenant.id])).rows[0].n)
      const orderState = async (orderId: string) => (await pg().raw(`select o.version, o.status, (select coalesce(sum(oi.quantity), 0)::int from order_item oi where oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null) as qty from "order" o where o.id = ?`, [orderId])).rows[0]

      const setup = async (tenant: any, tag: string, qty = 1) => {
        const o = await order(tenant, qty)
        await pay(o.id, `pay_${tag}_1`, OFFLINE_PROVIDER_ID, 11 * qty)
        await pay(o.id, `pay_${tag}_2`, OFFLINE_PROVIDER_ID, 11 * qty)
        const inv = await emitOrderInvoiced(c(), o.id, null, ON)
        expect(inv.status).toBe("created")
        return o as { id: string }
      }
      /** An edit that raises the order's quantity to `qty` (total 11.000 x qty), prepared up to and including the request; confirm is the committing call. */
      const prepareEdit = async (o: { id: string }, qty = 2) => {
        const item = await itemOf(o.id)
        expect((await call("post", "/admin/order-edits", { order_id: o.id })).status).toBe(200)
        expect((await call("post", `/admin/order-edits/${o.id}/items/item/${item}`, { quantity: qty })).status).toBe(200)
        expect((await call("post", `/admin/order-edits/${o.id}/request`, {})).status).toBe(200)
      }
      const confirmEdit = (o: { id: string }) => call("post", `/admin/order-edits/${o.id}/confirm`, {})
      /** A received return of `qty` units through the real Admin API (the items are marked shipped first: there is no fulfilment in this synthetic order). */
      const receiveReturn = async (o: { id: string }, qty: number) => {
        const item = await itemOf(o.id)
        await pg().raw(`update order_item set fulfilled_quantity = quantity, shipped_quantity = quantity, raw_fulfilled_quantity = raw_quantity, raw_shipped_quantity = raw_quantity where order_id = ?`, [o.id])
        const created = await call("post", "/admin/returns", { order_id: o.id })
        const rid = created.data.return?.id as string
        for (const [u, b] of [[`/admin/returns/${rid}/request-items`, { items: [{ id: item, quantity: qty }] }], [`/admin/returns/${rid}/request`, {}], [`/admin/returns/${rid}/receive`, {}], [`/admin/returns/${rid}/receive-items`, { items: [{ id: item, quantity: qty }] }]] as const) {
          const r = await call("post", u, b)
          expect([u, r.status]).toEqual([u, 200])
        }
        return rid
      }
      const confirmReturn = (rid: string) => call("post", `/admin/returns/${rid}/receive/confirm`, {})

      /** Holds the order's credit lock on its OWN connection, with the key written out literally (not through the helper under test). */
      const holder = (() => {
        let db: any
        return {
          open: () => { db = knex({ client: "pg", connection: (pg() as any).client.config.connection, pool: { min: 0, max: 4 } }) },
          close: async () => { await db?.destroy() },
          hold: async (tenantId: string, orderId: string) => {
            let release!: () => void
            let ready!: () => void
            const gate = new Promise<void>((r) => { release = r })
            const got = new Promise<void>((r) => { ready = r })
            const done = db.transaction(async (trx: any) => {
              await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:order-credit:${tenantId}:${orderId}`])
              ready()
              await gate
            })
            await got
            return { release: () => release(), done }
          },
        }
      })()

      beforeAll(async () => {
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `order-amend-${h}`, name: `order-amend-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
        // A platform administrator: the Medusa Admin API is reserved for them (platformAdminGuard); the amendment locks run after that check.
        const user: any = await (c().resolve(Modules.USER) as any).createUsers({ email: "amend-admin@sedra.test" })
        const auth: any = await (c().resolve(Modules.AUTH) as any).createAuthIdentities({ provider_identities: [{ provider: "emailpass", entity_id: "amend-admin@sedra.test" }], app_metadata: { user_id: user.id } })
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins([{ user_id: user.id }])
        const secret = c().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig.http.jwtSecret as string
        const token = jwt.sign({ actor_id: user.id, actor_type: "user", auth_identity_id: auth.id, app_metadata: { user_id: user.id } }, secret, { expiresIn: "4h" })
        H = { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true }
        holder.open()
      })
      afterAll(async () => { await holder.close() })

      /* ---------------------------------------------------------------------------------------------------------------- */
      it("control: an order that was not amended is credited as before (a partial cancellation after a refund credits the rest of the invoice)", async () => {
        const o = await setup(t.a, "ctl")
        await refundRow("refu_ctl_1", "pay_ctl_1", 6.6)
        expect((await emitPaymentRefunded(c(), "pay_ctl_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        const res = await emitOrderCancelled(c(), o.id, null, ON)
        expect(res.status).toBe("created")
        const stored = await rows(t.a, o.id, ["refu_ctl_1"])
        const cancel = stored.find((r) => r.type === "order.cancelled")
        expect(cancel.payload.credit_amount).toBe("4.400")
        expect(stored.concat(await rows(t.a, o.id, [o.id])).filter((r) => r.last_error_reason === "cancel_remainder_uncredited")).toHaveLength(0)
        expect(credited(stored, await posted(t.a, o.id))).toBe(11000)
      })

      it("an order amended DOWN after invoicing: the partial cancellation is held as before and the uncredited rest of the invoice is visible, never counted as a credit", async () => {
        const o = await setup(t.b, "down", 2)
        expect(await posted(t.b, o.id)).toBe(22000)
        await refundRow("refu_down_1", "pay_down_1", 6.6)
        expect((await emitPaymentRefunded(c(), "pay_down_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        await prepareEdit(o, 1)
        expect((await confirmEdit(o)).status).toBe(200)
        expect(await orderState(o.id)).toMatchObject({ qty: 1 })
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")
        await emitOrderCancelled(c(), o.id, null, ON)      // a replay records nothing twice
        const stored = await rows(t.b, o.id, ["refu_down_1", o.id])
        const partial = stored.find((r) => r.event_id === `ord_${o.id}:cancelled`)
        expect(partial).toMatchObject({ status: "held", last_error_reason: "erp_amount_cancel_unconfirmed", payload: { credit_amount: "4.400" } })
        const marker = (await pg().raw(`select event_id, status, last_error_reason, payload, meta from foulad_erp_outbox where tenant_id = ? and last_error_reason = 'cancel_remainder_uncredited' and source_id = ? and deleted_at is null`, [t.b.tenant.id, o.id])).rows
        expect(marker).toHaveLength(1)
        expect(marker[0]).toMatchObject({ event_id: `ord_${o.id}:cancel_uncredited`, status: "held", meta: { core: { currency: "BHD", invoice_total: "22.000", credited: "6.600", cancel_credit: "4.400", total: "11.000" } } })
        expect(marker[0].payload.credit_amount).toBeUndefined()
        expect(marker[0].payload.order_id).toBeUndefined()
        expect(credited(stored, 22000)).toBe(11000)      // the refund and the partial only
        const audits = (await pg().raw(`select result_summary from foulad_audit_log where tenant_id = ? and idempotency_key = ?`, [t.b.tenant.id, `ord_${o.id}:cancel_uncredited:held`])).rows
        expect(audits).toHaveLength(1)
        expect(audits[0].result_summary).toMatchObject({ total: "11.000" })
        expect((await erpSyncStatus(c(), t.b.tenant.id, ON)).outbox.held_cancel_uncredited).toBe(1)
        const report = buildRecoveryReport({ rows: await loadSlimRows(c(), t.b.tenant.id), tenants: [t.b.tenant], scope: { kind: "tenant", tenant_id: t.b.tenant.id } })
        expect(report.by_cause.held_cancel_uncredited).toMatchObject({ count: 1, release_path: false, amounts: { BHD: "11.000" } })
      })

      it(`amendment then credits, ${RUNS} fresh orders: an order amended UP after invoicing never lets cancellations or returns credit beyond the recorded invoice`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `up_${k}`)
          const invoice = await posted(t.a, o.id)
          expect(invoice).toBe(11000)
          await refundRow(`refu_up_${k}_1`, `pay_up_${k}_1`, 6.6)
          expect((await emitPaymentRefunded(c(), `pay_up_${k}_1`, null, ON)).map((x: any) => x.status)).toEqual(["created"])
          const before = md5s(await rows(t.a, o.id, [`refu_up_${k}_1`]))
          await prepareEdit(o, 2)
          expect((await confirmEdit(o)).status).toBe(200)
          expect(await orderState(o.id)).toMatchObject({ qty: 2 })        // the amendment is committed: the order now totals 22.000
          // The live order allows 22.000, the invoice that was posted 11.000: 6.600 already credited, so the rest of the LIVE order (15.400) does not fit.
          expect(await emitOrderCancelled(c(), o.id, null, ON)).toMatchObject({ status: "skipped", reason: "credit_exceeds_invoice" })
          // The uncredited 4.400 of the posted invoice is kept as one held row with the figures, audited once, counted, and never releasable.
          await emitOrderCancelled(c(), o.id, null, ON)
          const held = (await pg().raw(`select status, last_error_reason, payload, meta, depends_on from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null`, [t.a.tenant.id, `ord_${o.id}:cancelled`])).rows
          expect(held).toHaveLength(1)
          expect(held[0]).toMatchObject({ status: "held", last_error_reason: "cancel_remainder_uncredited", meta: { core: { currency: "BHD", invoice_total: "11.000", credited: "6.600", total: "4.400" } } })
          expect(held[0].payload.credit_amount).toBeUndefined()
          const audits = (await pg().raw(`select result_summary from foulad_audit_log where tenant_id = ? and idempotency_key = ?`, [t.a.tenant.id, `ord_${o.id}:cancelled:held`])).rows
          expect(audits).toHaveLength(1)
          expect(audits[0].result_summary).toMatchObject({ held: "cancel_remainder_uncredited", total: "4.400" })
          expect((await erpSyncStatus(c(), t.a.tenant.id, ON)).outbox.held_cancel_uncredited).toBe(k + 1)
          const report = buildRecoveryReport({ rows: await loadSlimRows(c(), t.a.tenant.id), tenants: [t.a.tenant], scope: { kind: "tenant", tenant_id: t.a.tenant.id } })
          expect(report.by_cause.held_cancel_uncredited).toMatchObject({ count: k + 1, release_path: false })
          expect(report.by_cause.held_cancel_uncredited.amounts.BHD).toBe(((k + 1) * 4.4).toFixed(3))
          await expect(releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: ["cancel_remainder_uncredited"], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "cancel_remainder_uncredited:order.cancelled" } as NodeJS.ProcessEnv })).rejects.toThrow()
          // A received return of one unit (11.000) would bring the credits to 17.600: kept as a HELD row (return-cap.ts), never sent.
          const rid = await receiveReturn(o, 1)
          expect((await confirmReturn(rid)).status).toBe(200)
          await emitOrderReturned(c(), o.id, rid, null, ON)
          const stored = await rows(t.a, o.id, [`refu_up_${k}_1`])
          const returned = stored.filter((r) => r.type === "order.returned")
          expect(returned.map((r) => [r.status, r.last_error_reason])).toEqual([["held", "credit_exceeds_invoice"]])
          expect(credited(stored.filter((r) => r.type !== "order.returned"), invoice)).toBeLessThanOrEqual(invoice)
          // The earlier credit is untouched (same event id, same stored bytes); no partial rows were written.
          for (const [id, md5] of Object.entries(before)) expect(md5s(stored)[id]).toBe(md5)
          expect(stored.filter((r) => r.type === "order.cancelled" && live(r))).toHaveLength(0)
        }
      })

      it(`races, ${RUNS} fresh orders: an order edit confirmed while refunds, a cancellation and a release are emitted keeps the credits within the recorded invoice`, async () => {
        const allow = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD_NOT_DEPLOYED}:payment.refunded` } as NodeJS.ProcessEnv
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `race_${k}`)
          const invoice = await posted(t.a, o.id)
          await refundRow(`refu_race_${k}_1`, `pay_race_${k}_1`, 6.6)
          await refundRow(`refu_race_${k}_2`, `pay_race_${k}_2`, 6.6)
          expect((await emitPaymentRefunded(c(), `pay_race_${k}_1`, null, OFF)).map((x: any) => x.status)).toEqual(["created"])   // held (standalone path off)
          const ids = [`refu_race_${k}_1`, `refu_race_${k}_2`]
          const held = (await rows(t.a, o.id, ids)).find((r) => r.event_id === `ref_refu_race_${k}_1:refunded`)
          expect(held).toMatchObject({ status: "held", last_error_reason: HELD_NOT_DEPLOYED })
          await prepareEdit(o, 2)
          const input = { tenantId: t.a.tenant.id, reasons: [HELD_NOT_DEPLOYED], env: allow }
          const preview = await releaseHeldEvents(c(), { ...input, dryRun: true })
          const started = Date.now()
          const res = await Promise.allSettled([
            confirmEdit(o),
            settle(() => emitPaymentRefunded(c(), `pay_race_${k}_2`, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
            settle(() => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest })),
            settle(() => emitPaymentRefunded(c(), `pay_race_${k}_1`, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
          ])
          expect(Date.now() - started).toBeLessThan(90_000)              // bounded: no deadlock
          for (const r of res.slice(1)) expect(["fulfilled"]).toContain(r.status)
          expect((res[0] as PromiseFulfilledResult<any>).value.status).toBe(200)
          const stored = await rows(t.a, o.id, ids)
          expect(credited(stored, invoice)).toBeLessThanOrEqual(invoice)
          const after = stored.find((r) => r.event_id === held.event_id)
          expect(after.md5).toBe(held.md5)                                 // the stored event is never rewritten, id unchanged
          expect(await orderState(o.id)).toMatchObject({ qty: 2 })
        }
      })

      it(`races, ${RUNS} fresh orders: a return received while the order is amended and credits are emitted credits at most the recorded invoice`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `rr_${k}`)
          const invoice = await posted(t.a, o.id)
          await refundRow(`refu_rr_${k}_1`, `pay_rr_${k}_1`, 6.6)
          const rid = await receiveReturn(o, 1)
          await prepareEdit(o, 2).catch(() => undefined)      // an edit may be refused while a return is active: the race below still holds
          const res = await Promise.allSettled([
            confirmReturn(rid),
            confirmEdit(o),
            settle(() => emitPaymentRefunded(c(), `pay_rr_${k}_1`, null, ON)),
            settle(() => emitOrderReturned(c(), o.id, rid, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
          ])
          for (const r of res) expect(r.status).toBe("fulfilled")
          const stored = await rows(t.a, o.id, [`refu_rr_${k}_1`])
          if (credited(stored, invoice) > invoice) throw new Error("EXCESS " + JSON.stringify(stored.map((r) => [r.type, r.status, r.payload?.amount, r.payload?.credit_amount, r.payload?.lines, r.payload?.invoice_ref])) + JSON.stringify(res.map((r: any) => r.value?.status ?? r.value?.length ?? r.reason?.message)))
          expect(credited(stored, invoice)).toBeLessThanOrEqual(invoice)
        }
      })

      it(`a full cancellation credit note is stored before a return is confirmed received: the receipt is then recorded without money, ${RUNS} fresh orders`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `fc_${k}`)
          const invoice = await posted(t.a, o.id)
          const rid = await receiveReturn(o, 1)
          // No receipt is confirmed yet: the cancellation is the full credit note of the invoice (no credit_amount).
          expect(await emitOrderCancelled(c(), o.id, null, ON)).toMatchObject({ status: "created" })
          expect((await confirmReturn(rid)).status).toBe(200)
          await settle(() => emitOrderReturned(c(), o.id, rid, null, ON))
          const stored = await rows(t.a, o.id)
          expect(stored.filter((r) => r.type === "order.cancelled" && live(r)).map((r) => r.payload?.credit_amount)).toEqual([undefined])
          expect(credited(stored, invoice)).toBeLessThanOrEqual(invoice)
          // The receipt is not dropped: it is recorded without money (skipped), never sent.
          expect(stored.filter((r) => r.type === "order.returned").every((r) => r.status === "skipped")).toBe(true)
        }
      })

      /* ------------------------------------------------------------------ deterministic lock probes (skip proof) */

      /** Fires `start()` while the order's credit lock is held elsewhere: nothing may complete or be written until the lock is released. */
      const blocked = async (tenant: any, orderId: string, start: () => Promise<any>, unchanged: () => Promise<unknown>, waitMs = 1200) => {
        const h = await holder.hold(tenant.tenant.id, orderId)
        let p: Promise<any> | undefined
        try {
          const before = JSON.stringify(await unchanged())
          let settledAt = 0
          p = start().then((r) => { settledAt = Date.now(); return r }, (e) => { settledAt = Date.now(); throw e })
          p.catch(() => undefined)
          await sleep(waitMs)
          expect(settledAt).toBe(0)                                   // still waiting for the lock
          expect(JSON.stringify(await unchanged())).toBe(before)       // and nothing was written
          const releasedAt = Date.now()
          h.release()
          const out = await p.catch((e: any) => e)
          expect(settledAt).toBeGreaterThanOrEqual(releasedAt)         // it ran only after the release
          return out
        } finally {
          h.release()                                                  // never leave the lock held when an assertion fails
          await h.done
          await p?.catch(() => undefined)
        }
      }

      const shipped = (orderId: string) => pg().raw(`update order_item set fulfilled_quantity = quantity, shipped_quantity = quantity, raw_fulfilled_quantity = raw_quantity, raw_shipped_quantity = raw_quantity where order_id = ?`, [orderId])
      const moneyState = (orderId: string) => pg().raw(`select (select count(*)::int from order_credit_line where order_id = ?) as cl, (select count(*)::int from refund r join payment p on p.id = r.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ?) as rf, (select count(*)::int from capture cp join payment p on p.id = cp.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ?) as cp, (select count(*)::int from order_payment_collection where order_id = ?) as pcs`, [orderId, orderId, orderId, orderId]).then((x: any) => x.rows[0])
      /** One case per guarded route: a prepared order, the request, and what must not change while the lock is held. */
      const ROUTE_CASES: [string, () => Promise<void>][] = [
        ["POST /admin/order-edits/:id/confirm", async () => {
          const o = await setup(t.a, `p_edit_${++n}`); await prepareEdit(o, 2)
          const r = await blocked(t.a, o.id, () => raw("post", `/admin/order-edits/${o.id}/confirm`, {}), () => orderState(o.id))
          expect(r.status).toBe(200); expect(await orderState(o.id)).toMatchObject({ qty: 2 })
        }],
        ["POST /admin/order-edits/:id/request", async () => {
          const o = await order(t.a); const item = await itemOf(o.id)
          await call("post", "/admin/order-edits", { order_id: o.id }); await call("post", `/admin/order-edits/${o.id}/items/item/${item}`, { quantity: 2 })
          const st = () => pg().raw(`select status from order_change where order_id = ? order by created_at desc limit 1`, [o.id]).then((x: any) => x.rows[0])
          expect((await blocked(t.a, o.id, () => raw("post", `/admin/order-edits/${o.id}/request`, {}), st)).status).toBe(200)
        }],
        ["DELETE /admin/order-edits/:id", async () => {
          const o = await order(t.a); const item = await itemOf(o.id)
          await call("post", "/admin/order-edits", { order_id: o.id }); await call("post", `/admin/order-edits/${o.id}/items/item/${item}`, { quantity: 2 })
          const st = () => pg().raw(`select count(*)::int as n from order_change where order_id = ? and status = 'pending' and deleted_at is null`, [o.id]).then((x: any) => x.rows[0])
          expect((await blocked(t.a, o.id, () => raw("delete", `/admin/order-edits/${o.id}`), st)).status).toBe(200)
        }],
        ["POST /admin/orders/:id/cancel", async () => {
          const o = await order(t.a)
          expect((await blocked(t.a, o.id, () => raw("post", `/admin/orders/${o.id}/cancel`, {}), () => orderState(o.id))).status).toBe(200)
          expect((await orderState(o.id)).status).toBe("canceled")
        }],
        ["POST /admin/orders/:id/credit-lines", async () => {
          const o = await order(t.a)
          await blocked(t.a, o.id, () => raw("post", `/admin/orders/${o.id}/credit-lines`, { amount: 1, reference: "order", reference_id: o.id }), () => moneyState(o.id))
          expect((await moneyState(o.id)).cl).toBe(1)
        }],
        ["POST /admin/payments/:id/refund", async () => {
          const o = await order(t.a); await pay(o.id, `pay_pr_${++n}`, OFFLINE_PROVIDER_ID, 11)
          const id = `pay_pr_${n}`
          await blocked(t.a, o.id, () => raw("post", `/admin/payments/${id}/refund`, { amount: 1 }), () => moneyState(o.id))
        }],
        ["POST /admin/payments/:id/capture", async () => {
          const o = await order(t.a); await pay(o.id, `pay_pc_${++n}`, OFFLINE_PROVIDER_ID, 5, false)
          const id = `pay_pc_${n}`
          await blocked(t.a, o.id, () => raw("post", `/admin/payments/${id}/capture`, {}), () => moneyState(o.id))
        }],
        ["POST /admin/payment-collections", async () => {
          const o = await order(t.a)
          await blocked(t.a, o.id, () => raw("post", "/admin/payment-collections", { order_id: o.id, amount: 1 }), () => moneyState(o.id))
          expect((await moneyState(o.id)).pcs).toBe(1)
        }],
        ["POST /admin/payment-collections/:id/mark-as-paid", async () => {
          const o = await order(t.a); const pcId = await pay(o.id, `pay_mp_${++n}`, OFFLINE_PROVIDER_ID, 5, false)
          await blocked(t.a, o.id, () => raw("post", `/admin/payment-collections/${pcId}/mark-as-paid`, { order_id: o.id }), () => moneyState(o.id))
        }],
        ["POST /admin/returns/:id/request and /receive/confirm", async () => {
          const o = await order(t.a); const item = await itemOf(o.id); await shipped(o.id)
          const rid = (await call("post", "/admin/returns", { order_id: o.id })).data.return.id
          await call("post", `/admin/returns/${rid}/request-items`, { items: [{ id: item, quantity: 1 }] })
          const ret = () => pg().raw(`select status from "return" where id = ?`, [rid]).then((x: any) => x.rows[0])
          const confirmed = () => pg().raw(`select count(*)::int as n from order_change where return_id = ? and status = 'confirmed'`, [rid]).then((x: any) => x.rows[0])
          expect((await blocked(t.a, o.id, () => raw("post", `/admin/returns/${rid}/request`, {}), confirmed)).status).toBe(200)
          await call("post", `/admin/returns/${rid}/receive`, {}); await call("post", `/admin/returns/${rid}/receive-items`, { items: [{ id: item, quantity: 1 }] })
          expect((await blocked(t.a, o.id, () => raw("post", `/admin/returns/${rid}/receive/confirm`, {}), ret)).status).toBe(200)
          expect((await ret()).status).toBe("received")
        }],
        ["POST /admin/returns/:id/cancel", async () => {
          const o = await order(t.a); const item = await itemOf(o.id); await shipped(o.id)
          const rid = (await call("post", "/admin/returns", { order_id: o.id })).data.return.id
          await call("post", `/admin/returns/${rid}/request-items`, { items: [{ id: item, quantity: 1 }] }); await call("post", `/admin/returns/${rid}/request`, {})
          const ret = () => pg().raw(`select status from "return" where id = ?`, [rid]).then((x: any) => x.rows[0])
          await blocked(t.a, o.id, () => raw("post", `/admin/returns/${rid}/cancel`, {}), ret)
          expect((await ret()).status).toBe("canceled")
        }],
        ["POST /admin/exchanges/:id/request", async () => {
          const o = await order(t.a); const item = await itemOf(o.id); await shipped(o.id)
          const id = (await call("post", "/admin/exchanges", { order_id: o.id })).data.exchange?.id
          await call("post", `/admin/exchanges/${id}/inbound/items`, { items: [{ id: item, quantity: 1 }] })
          const st = () => pg().raw(`select count(*)::int as n from order_change where exchange_id = ? and status = 'confirmed'`, [id]).then((x: any) => x.rows[0])
          await blocked(t.a, o.id, () => raw("post", `/admin/exchanges/${id}/request`, {}), st)
        }],
        ["POST /admin/exchanges/:id/cancel", async () => {
          const o = await order(t.a); const id = (await call("post", "/admin/exchanges", { order_id: o.id })).data.exchange?.id
          const st = () => pg().raw(`select canceled_at from order_exchange where id = ?`, [id]).then((x: any) => x.rows[0])
          await blocked(t.a, o.id, () => raw("post", `/admin/exchanges/${id}/cancel`, {}), st)
        }],
        ["POST /admin/claims/:id/request and /cancel", async () => {
          const o = await order(t.a); const item = await itemOf(o.id); await shipped(o.id)
          const id = (await call("post", "/admin/claims", { order_id: o.id, type: "replace" })).data.claim?.id
          await call("post", `/admin/claims/${id}/claim-items`, { items: [{ id: item, quantity: 1, reason: "other" }] })
          const st = () => pg().raw(`select count(*)::int as n from order_change where claim_id = ? and status = 'confirmed'`, [id]).then((x: any) => x.rows[0])
          await blocked(t.a, o.id, () => raw("post", `/admin/claims/${id}/request`, {}), st)
          const can = () => pg().raw(`select canceled_at from order_claim where id = ?`, [id]).then((x: any) => x.rows[0])
          await blocked(t.a, o.id, () => raw("post", `/admin/claims/${id}/cancel`, {}), can)
        }],
        ["POST /admin/draft-orders/:id/edit/confirm, /edit/request and /convert-to-order", async () => {
          const o = await order(t.a)
          for (const [u, body] of [[`/admin/draft-orders/${o.id}/edit/request`, {}], [`/admin/draft-orders/${o.id}/edit/confirm`, {}], [`/admin/draft-orders/${o.id}/convert-to-order`, {}]] as const) {
            await blocked(t.a, o.id, () => raw("post", u, body), () => orderState(o.id))
          }
        }],
        ["POST /admin/orders/:id/payment-sessions/authorize and /fulfillments", async () => {
          const o = await order(t.a); const itemId = await itemOf(o.id)
          await blocked(t.a, o.id, () => raw("post", `/admin/orders/${o.id}/payment-sessions/authorize`, { payment_session_id: "payses_none" }), () => moneyState(o.id))
          await blocked(t.a, o.id, () => raw("post", `/admin/orders/${o.id}/fulfillments`, { items: [{ id: itemId, quantity: 1 }], location_id: "sloc_none" }), () => orderState(o.id))
        }],
      ]
      for (const [name, run] of ROUTE_CASES) it(`guarded route waits for the order credit lock and writes nothing meanwhile: ${name}`, run)

      it("a fulfilment created through orders.fulfillment.create, and the vending dispense confirmation and failure, wait for the order credit lock", async () => {
        // orders.fulfillment.create (the state orders.cancel refuses on)
        const owner: any = await (c().resolve(Modules.USER) as any).createUsers({ email: "amend-owner@merchant.test" })
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: t.a.tenant.id, actor_type: "user", actor_id: owner.id, role: "owner" }])
        const tok = (await issueSession(c(), owner.id, "email" as any)).access_token
        const o = await order(t.a)
        const item = await itemOf(o.id)
        const frame = () => pg().raw(`select count(*)::int as n from order_fulfillment where order_id = ?`, [o.id]).then((x: any) => x.rows[0])
        await blocked(t.a, o.id, () => api.post("/sedra/app/invoke/orders.fulfillment.create", { tenant: t.a.tenant.id, input: { order_id: o.id, items: [{ id: item, quantity: 1 }] }, idempotency_key: `amend-ful-${++n}` }, { headers: { authorization: `Bearer ${tok}` }, validateStatus: () => true }), frame, 3000)
        // the vending dispense failure cancels (and so refunds) the order; the confirmation captures: both under the order lock, status re-read inside it
        const dev = { id: "dev_amend", tenant_id: t.a.tenant.id, stock_location_id: "sloc_none" }
        const mkVend = async (orderId: string, cart: string) => (c().resolve(DEVICE_MODULE) as any).createVendTransactions({ device_id: dev.id, tenant_id: t.a.tenant.id, cart_id: cart, status: "paid", items: [], amount: 11, currency_code: "bhd", order_id: orderId })
        const vendStatus = (id: string) => (c().resolve(DEVICE_MODULE) as any).retrieveVendTransaction(id).then((v: any) => ({ status: v.status }))
        const o2 = await order(t.a)
        const vend = await mkVend(o2.id, "cart_amend")
        await blocked(t.a, o2.id, () => reportDispenseFailure(c(), dev, vend.id, "jam"), async () => ({ vend: await vendStatus(vend.id), order: await orderState(o2.id) }), 3000)
        expect((await vendStatus(vend.id)).status).toBe("refunded")
        const o3 = await order(t.a)
        const vend3 = await mkVend(o3.id, "cart_amend3")
        await blocked(t.a, o3.id, () => confirmDispensed(c(), dev, vend3.id), async () => ({ vend: await vendStatus(vend3.id), order: await orderState(o3.id) }), 3000)
      })

      it("an emitter reads the order INSIDE the credit lock: an order changed while it waits is judged and built as committed", async () => {
        const o = await setup(t.a, "inlock")
        const rid = await receiveReturn(o, 1)
        expect((await confirmReturn(rid)).status).toBe(200)
        await sleep(1500)                                                  // the app's own subscriber may have emitted it already: start from no row
        await pg().raw(`delete from foulad_erp_outbox where tenant_id = ? and event_id = ?`, [t.a.tenant.id, `ret_${rid}:returned`])
        const h = await holder.hold(t.a.tenant.id, o.id)
        const p = emitOrderReturned(c(), o.id, rid, null, ON)
        await sleep(800)
        await pg().raw(`update order_line_item set variant_sku = 'SKU-AFTER-AMEND' where id in (select item_id from order_item where order_id = ?)`, [o.id])
        h.release(); await h.done
        const res: any = await p
        expect(res.status).toBe("created")
        expect(res.row.payload.lines[0].sku).toBe("SKU-AFTER-AMEND")      // built from the committed order, not from a read taken before the lock
      })

      it("an offline payment record of an order waits for the order credit lock (it reads the outstanding amount the order's total decides)", async () => {
        const o = await order(t.a)
        const ctx: any = { container: c(), actor: { type: "user", id: "user_amend", scopes: "*", platformAdmin: false, memberships: { [t.a.tenant.id]: "owner" } }, tenantId: t.a.tenant.id, channel: "app", requestId: `req_amend_${++n}`, idempotencyKey: `idem-amend-${n}`, approvedExecution: null }
        const records = () => pg().raw(`select count(*)::int as n from foulad_payment_record where tenant_id = ? and target_id = ?`, [t.a.tenant.id, o.id]).then((x: any) => x.rows[0])
        const out = await blocked(t.a, o.id, () => recordPayment(ctx, { target: { type: "order", id: o.id }, amount: 5, method: "cash_in_store", note: "cash", idempotency_key: `amend-rec-${n}` } as any), records)
        expect(out?.record?.amount ?? out?.record?.id ?? out).toBeTruthy()
        expect((await records()).n).toBe(1)
      })

      it("a wait over the bound ends in the retryable 409 refund_in_progress with nothing changed, and the retry then succeeds", async () => {
        const o = await setup(t.a, "bound")
        await prepareEdit(o, 2)
        const h = await holder.hold(t.a.tenant.id, o.id)
        const stateBefore = await orderState(o.id)
        const outboxBefore = await outboxCount(t.a)
        const t0 = Date.now()
        const r = await raw("post", `/admin/order-edits/${o.id}/confirm`, {})
        const waited = Date.now() - t0
        expect(r.status).toBe(409)
        expect(r.data?.error?.details).toMatchObject({ reason: "refund_in_progress", retryable: true })
        expect(waited).toBeGreaterThanOrEqual(3500)
        expect(waited).toBeLessThan(15_000)
        expect(await orderState(o.id)).toEqual(stateBefore)              // the handler never ran
        expect(await outboxCount(t.a)).toBe(outboxBefore)
        h.release(); await h.done
        expect((await raw("post", `/admin/order-edits/${o.id}/confirm`, {})).status).toBe(200)
        expect(await orderState(o.id)).toMatchObject({ qty: 2 })
      })

      it("tenant and order isolation: another order's lock, or the same order id under another business, never blocks an amendment", async () => {
        const a = await setup(t.a, "iso_a"), other = await setup(t.a, "iso_other")
        await prepareEdit(a, 2)
        const h1 = await holder.hold(t.a.tenant.id, other.id)             // another order of the same business
        const h2 = await holder.hold(t.b.tenant.id, a.id)                 // the same order id, keyed under another business
        const t0 = Date.now()
        const r = await raw("post", `/admin/order-edits/${a.id}/confirm`, {})
        expect(r.status).toBe(200)
        expect(Date.now() - t0).toBeLessThan(3500)
        h1.release(); h2.release(); await h1.done; await h2.done
        // And the business B order, amended at the same time as A's credits, is judged on its own invoice.
        const b = await setup(t.b, "iso_b")
        await refundRow("refu_iso_b_1", "pay_iso_b_1", 6.6)
        await prepareEdit(b, 2)
        await Promise.all([confirmEdit(b), settle(() => emitPaymentRefunded(c(), "pay_iso_b_1", null, ON)), settle(() => emitOrderCancelled(c(), a.id, null, ON))])
        for (const [tenant, o] of [[t.a, a], [t.b, b]] as const) {
          const stored = await rows(tenant, o.id, ["refu_iso_b_1"])
          expect(credited(stored, await posted(tenant, o.id))).toBeLessThanOrEqual(11000)
          expect(stored.every((r) => r.payload?.order_id === o.id || r.status === "failed_permanent" || r.payload?.held)).toBe(true)
        }
      })

      it("event ids are deterministic and unchanged by an amendment: a replay of every emit rewrites nothing", async () => {
        const o = await setup(t.a, "ids")
        await refundRow("refu_ids_1", "pay_ids_1", 6.6)
        await emitPaymentRefunded(c(), "pay_ids_1", null, ON)
        const before = await rows(t.a, o.id, ["refu_ids_1"])
        await prepareEdit(o, 2)
        await confirmEdit(o)
        await Promise.all([emitPaymentRefunded(c(), "pay_ids_1", null, ON), emitOrderCancelled(c(), o.id, null, ON)])
        const after = await rows(t.a, o.id, ["refu_ids_1"])
        for (const r of before) expect(after.find((x) => x.event_id === r.event_id)?.md5).toBe(r.md5)
        for (const r of after) expect(r.event_id).toMatch(new RegExp(`^(ord_${o.id}:(invoiced|cancelled)|ref_refu_ids_1:refunded|ret_.*:returned)$`))
        void ERP_MODULE
      })
    })
  },
})
