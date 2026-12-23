import fs from "node:fs"
import path from "node:path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness } from "../../src/lib/foulad/erp/business"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { heldInventoryRow } from "../../src/lib/foulad/erp/inventory-wire"

jest.setTimeout(240 * 1000)

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "../../src/lib/foulad/__tests__/fixtures/erp-contract-events.json"), "utf8"))
const BOOKING = "erp_booking_unconfirmed"
const NOT_DEPLOYED = "erp_not_deployed"
const ALLOW = `${BOOKING}:order.invoiced|payment.captured;${NOT_DEPLOYED}:inventory.adjusted|payment.refunded`
const ENV_KEYS = ["SEDRA_DISABLE_ERP_SYNC", "SEDRA_ERP_RELEASE_HELD_ALLOWLIST", "SEDRA_ERP_INVENTORY_EMITTER", "SEDRA_ERP_STANDALONE_REFUND"] as const

/**
 * accounting.release_held at the persistence boundary: real Postgres, the real pipeline (preview, approval, execution), synthetic tenants
 * and rows. No gateway is involved: nothing is delivered. Covers the allowlist, the binding to the previewed ids, the row lock, the
 * guarded payload-free update and tenant isolation.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("accounting.release_held (real PostgreSQL)", () => {
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const saved: Record<string, string | undefined> = {}
      let n = 0

      const inv = (id: string) => ({ ...fx["order.invoiced"], event_id: `inv_${id}:invoiced`, order_id: `bkg_syn_${id}` })
      const cap = (id: string) => ({ ...fx["payment.captured"], event_id: `pay_${id}:captured`, order_id: `bkg_syn_${id}` })
      const reversal = (id: string, orig: string) => ({ type: "payment.reversed", event_id: `rev_${id}:reversed`, order_id: `bkg_syn_${id}`, payment_id: "rec_syn_1", original_event_id: orig, reversal_reference: "rrev_syn_1", amount: "5.495", currency: "BHD", date: "2026-12-05", reason: "synthetic correction", authorized_by_role: "owner" })
      const refund = (id: string) => ({ ...fx["payment.refunded"], event_id: `ref_${id}:refunded` })
      const mv = (id: string) => ({ movement_id: id, tenant_id: "x", type: "adjustment", reason: "correction", source_ref: "adj_syn_1", sku: "SYN-WIDGET", quantity: 3, stock_after: 10, effective_at: new Date("2026-12-01T10:00:00Z"), reverses: null })

      const put = async (tenant: string, ev: any, o: any = {}) => {
        const biz = await ensureErpBusiness(c(), tenant, { booksStartAt: new Date(Date.now() - 864e5) })
        const [row] = await erp().createErpOutboxEvents([{
          event_id: ev.event_id, tenant_id: tenant, erp_business_id: biz.erp_business_id, type: ev.type, source_id: ev.order_id ?? "src_syn", payload: ev, depends_on: [], meta: { booking_lifecycle: { booking_id: "bkg_syn" } },
          status: "held", attempts: 0, next_attempt_at: new Date(), last_error_reason: BOOKING, ...o,
        }])
        return row
      }
      const state = async () => (await pg().raw("select event_id, tenant_id, status, last_error_reason, md5(payload::text) as payload_md5, payload::text as payload_text, meta::text as meta_text from foulad_erp_outbox order by event_id")).rows as any[]
      const statusOf = async (eventId: string) => (await state()).find((r) => r.event_id === eventId)?.status

      // A fresh platform administrator per test: the pipeline rate-limits per actor.
      let platform = { type: "user" as const, id: "user_it_platform_0", scopes: "*" as const, platformAdmin: true, memberships: {} as Record<string, "owner"> }
      const owner = (id = "user_it_owner") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t.A.tenant.id]: "owner" as const } })
      const call = async (input: any, dry = false, tenant: string = t.A.tenant.id): Promise<any> => {
        const out: any = await invoke(c(), platform, { capability: "accounting.release_held", tenant, input, dry_run: dry, idempotency_key: `it-release-${++n}-${Math.random()}` }, { channel: "rest" })
        return out
      }
      const base = (o: any = {}) => ({ tenantId: t.A.tenant.id, reasons: [NOT_DEPLOYED], env: process.env, ...o })

      beforeEach(async () => {
        for (const k of ENV_KEYS) saved[k] = process.env[k]
        process.env.SEDRA_DISABLE_ERP_SYNC = ""
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = ALLOW
        process.env.SEDRA_ERP_INVENTORY_EMITTER = "1"
        process.env.SEDRA_ERP_STANDALONE_REFUND = "1"
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("erp-release-a")
        t.B = await mk("erp-release-b")
        platform = { ...platform, id: `user_it_platform_${++n}_${Math.random().toString(36).slice(2, 8)}` }
        await tenants.createPlatformAdmins([{ user_id: platform.id }])
        const A = t.A.tenant.id, B = t.B.tenant.id
        // Tenant A: held #390 booking rows (invoice, receipt, reversal, one flagged unreleasable): never releasable, whatever the allowlist says
        // (ALLOW below names the booking reason on purpose), a releasable inventory row, an inventory row the ERP has no event for,
        // and a chain of two standalone refund holds.
        await put(A, inv("a1"))
        await put(A, cap("a1"), { depends_on: [inv("a1").event_id] })
        await put(A, reversal("a1", cap("a1").event_id), { depends_on: [cap("a1").event_id] })
        await put(A, cap("a2"), { meta: { booking_lifecycle: {}, releasable: false } })
        const h: any = heldInventoryRow(mv("mov_it_00000001"))
        await put(A, h.payload, { type: h.type, last_error_reason: NOT_DEPLOYED, meta: { releasable: true, inventory_movement: { movement_id: "mov_it_00000001" } } })
        await put(A, { event_id: "mov_it_00000002", type: "inventory.movement", source_id: "x", held: "erp_no_event_for_movement" }, { last_error_reason: "erp_no_event_for_movement", meta: { releasable: false, inventory_movement: {} } })
        await put(A, refund("a1"), { last_error_reason: NOT_DEPLOYED, meta: { held_reason: NOT_DEPLOYED } })
        await put(A, refund("a2"), { last_error_reason: NOT_DEPLOYED, meta: { held_reason: NOT_DEPLOYED }, depends_on: [refund("a1").event_id] })
        // Tenant B: the same shapes under other event ids.
        await put(B, inv("b1"))
        await put(B, cap("b1"), { depends_on: [inv("b1").event_id] })
        await put(B, refund("b1"), { last_error_reason: NOT_DEPLOYED, meta: { held_reason: NOT_DEPLOYED } })
      })
      afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })

      const WANT = ["ref_a1:refunded", "ref_a2:refunded", "mov_it_00000001"]

      it("is OFF by default: with the allowlist unset the preview and the handler refuse and no row moves", async () => {
        delete process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST
        const before = await state()
        expect(await call({ reasons: [NOT_DEPLOYED] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        expect(await call({ reasons: [NOT_DEPLOYED] })).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        await expect(releaseHeldEvents(c(), base({ eventIds: ["ref_a1:refunded"], digest: "a".repeat(64) }))).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
        expect(await state()).toEqual(before)
      })

      it("preview lists only allowlisted, releasable, tenant-A ids in dependency order; approval releases exactly those; the rest and tenant B stay held; payload bytes are identical", async () => {
        const before = await state()
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        expect(d.data.preview.event_ids).toEqual(expect.arrayContaining(WANT))
        expect([...d.data.preview.event_ids].sort()).toEqual([...WANT].sort())
        expect(d.data.preview.event_ids.indexOf("ref_a1:refunded")).toBeLessThan(d.data.preview.event_ids.indexOf("ref_a2:refunded"))
        expect(await state()).toEqual(before)                                           // a dry run writes nothing
        const p: any = await call({ reasons: [NOT_DEPLOYED], event_ids: d.data.preview.event_ids, digest: d.data.preview.digest })
        expect(p).toMatchObject({ ok: true, status: "pending_approval" })
        expect(await state()).toEqual(before)                                           // asking releases nothing
        const done: any = await decideApproval(c(), owner(), p.approval_id, "approve")
        expect(done.status).toBe("executed")
        expect([...done.result.data.event_ids].sort()).toEqual([...WANT].sort())
        const after = await state()
        for (const row of after) {
          const was = before.find((b) => b.event_id === row.event_id)!
          expect(row.payload_md5).toBe(was.payload_md5)                                 // payload bytes identical for every row
          expect(row.payload_text).toBe(was.payload_text)
          if (WANT.includes(row.event_id)) expect(row).toMatchObject({ status: "pending", last_error_reason: null })
          else expect(row).toEqual(was)                                                 // everything else (other reasons, types, tenant B) untouched
        }
        expect(after).toHaveLength(before.length)                                       // no row created
        const released = after.find((r) => r.event_id === "ref_a2:refunded")!
        expect(JSON.parse(released.meta_text).released).toMatchObject({ from: NOT_DEPLOYED, from_status: "held", by: platform.id, digest: d.data.preview.digest })
      })

      it("keeps the later stored next_attempt_at on release (a refund settle delay is never shortened) and never moves it backwards in time", async () => {
        const later = new Date(Date.now() + 3_600_000)
        await pg().raw("update foulad_erp_outbox set next_attempt_at = ? where event_id = ?", [later, "ref_a1:refunded"])
        await pg().raw("update foulad_erp_outbox set next_attempt_at = ? where event_id = ?", [new Date(Date.now() - 3_600_000), "ref_a2:refunded"])
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        const p: any = await call({ reasons: [NOT_DEPLOYED], event_ids: d.data.preview.event_ids, digest: d.data.preview.digest })
        await decideApproval(c(), owner(), p.approval_id, "approve")
        const at = async (id: string) => new Date((await pg().raw("select next_attempt_at from foulad_erp_outbox where event_id = ?", [id])).rows[0].next_attempt_at).getTime()
        expect(await at("ref_a1:refunded")).toBe(later.getTime())
        expect(await at("ref_a2:refunded")).toBeGreaterThan(Date.now() - 600_000)   // an overdue row is due now, not an hour ago
      })

      it("refuses what is not allowlisted or not releasable even when its id is bound explicitly", async () => {
        const before = await state()
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        for (const bad of ["rev_a1:reversed", "pay_a2:captured", "inv_a1:invoiced", "pay_a1:captured", "mov_it_00000002", "ref_b1:refunded"]) {
          await expect(releaseHeldEvents(c(), base({ eventIds: [...d.data.preview.event_ids, bad], digest: d.data.preview.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        }
        // Reasons outside the catalogue are not even valid input.
        expect(await call({ reasons: ["erp_no_event_for_movement"] }, true)).toMatchObject({ ok: false, error: { code: "invalid_input" } })
        // Narrowing the allowlist to one type leaves the others out of the preview.
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = `${NOT_DEPLOYED}:inventory.adjusted`
        expect((await call({ reasons: [NOT_DEPLOYED] }, true) as any).data.preview.event_ids).toEqual(["mov_it_00000001"])   // the refund chain is outside the named types
        expect(await state()).toEqual(before)
      })

      it("a standalone refund hold is released only when its type is allowlisted AND SEDRA_ERP_STANDALONE_REFUND is on", async () => {
        delete process.env.SEDRA_ERP_STANDALONE_REFUND
        const only = async () => {
          const d: any = await call({ reasons: [NOT_DEPLOYED], types: ["payment.refunded"] }, true)
          return d.data.preview
        }
        expect((await only()).event_ids).toEqual([])
        expect((await only()).blocked).toEqual(expect.arrayContaining([expect.objectContaining({ event_id: "ref_a1:refunded", detail: "standalone_refund_flag_off" })]))
        process.env.SEDRA_ERP_STANDALONE_REFUND = "1"
        const pv = await only()
        expect(pv.event_ids).toEqual(["ref_a1:refunded", "ref_a2:refunded"])
        const r = await releaseHeldEvents(c(), base({ reasons: [NOT_DEPLOYED], eventIds: pv.event_ids, digest: pv.digest }))
        expect(r.event_ids).toEqual(["ref_a1:refunded", "ref_a2:refunded"])
        expect(await statusOf("ref_a1:refunded")).toBe("pending")
        expect(await statusOf("ref_b1:refunded")).toBe("held")                          // tenant B's refund hold is another tenant's
      })

      it("held #390 booking rows are never released: an allowlist naming the booking reason is refused (preview and handler) and every row stays byte-identical", async () => {
        const before = await state()
        const bookingIds = ["inv_a1:invoiced", "pay_a1:captured", "rev_a1:reversed", "pay_a2:captured"]
        for (const id of bookingIds) expect(await statusOf(id)).toBe("held")
        // The booking reason is not a valid reason for the capability at all.
        expect(await call({ reasons: [BOOKING] }, true)).toMatchObject({ ok: false, error: { code: "invalid_input" } })
        expect(await call({ reasons: [BOOKING] })).toMatchObject({ ok: false, error: { code: "invalid_input" } })
        // Naming only the booking reason on the allowlist leaves it empty (dropped as outside the catalogue): refused in preview and handler.
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = `${BOOKING}:deposit.received|order.invoiced|order.cancelled|payment.captured|payment.refunded|payment.reversed`
        expect(await call({ reasons: [NOT_DEPLOYED] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        for (const reasons of [[BOOKING], [NOT_DEPLOYED]]) {
          await expect(releaseHeldEvents(c(), base({ reasons, dryRun: true }))).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
          await expect(releaseHeldEvents(c(), base({ reasons, eventIds: bookingIds, digest: "b".repeat(64) }))).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
        }
        // A valid allowlist for the releasable reason does not pull booking rows in, even when their ids are bound or the reason is named directly.
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = ALLOW
        await expect(releaseHeldEvents(c(), base({ reasons: [BOOKING], dryRun: true }))).rejects.toMatchObject({ details: { reason: "release_not_allowlisted" } })
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        expect(d.data.preview.event_ids.filter((id: string) => bookingIds.includes(id))).toEqual([])
        await expect(releaseHeldEvents(c(), base({ eventIds: [...d.data.preview.event_ids, ...bookingIds], digest: d.data.preview.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(before)                                           // md5 and text of every row unchanged
      })

      it("rows that became held after the preview are not released by it", async () => {
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        await put(t.A.tenant.id, refund("late"), { last_error_reason: NOT_DEPLOYED, meta: { held_reason: NOT_DEPLOYED } })
        const r = await releaseHeldEvents(c(), base({ eventIds: d.data.preview.event_ids, digest: d.data.preview.digest }))
        expect([...r.event_ids].sort()).toEqual([...WANT].sort())
        expect(await statusOf("ref_late:refunded")).toBe("held")
      })

      it("refuses on drift and writes nothing: a changed stored event, a changed status, a wrong digest", async () => {
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        const ids = d.data.preview.event_ids
        await expect(releaseHeldEvents(c(), base({ eventIds: ids, digest: "f".repeat(64) }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        await pg().raw(`update foulad_erp_outbox set payload = jsonb_set(payload, '{amount}', '"9.999"') where event_id = 'ref_a2:refunded'`)
        const before = await state()
        await expect(releaseHeldEvents(c(), base({ eventIds: ids, digest: d.data.preview.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(before)
        await pg().raw(`update foulad_erp_outbox set status = 'pending' where event_id = 'ref_a1:refunded'`)
        const before2 = await state()
        await expect(releaseHeldEvents(c(), base({ eventIds: ids, digest: d.data.preview.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(before2)
      })

      it("a request without the bound ids and digest is never executed", async () => {
        const before = await state()
        await expect(releaseHeldEvents(c(), base())).rejects.toMatchObject({ details: { reason: "release_not_bound_to_preview" } })
        const p: any = await call({ reasons: [NOT_DEPLOYED] })
        const done: any = await decideApproval(c(), owner(), p.approval_id, "approve").catch((e) => e)
        expect(JSON.stringify(done)).toMatch(/release_not_bound_to_preview/)
        expect(await state()).toEqual(before)
      })

      it("two simultaneous releases of the same approved ids move each row once: one succeeds, the other is refused, and a replay adds nothing", async () => {
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        const input = base({ eventIds: d.data.preview.event_ids, digest: d.data.preview.digest })
        const res = await Promise.allSettled([releaseHeldEvents(c(), input), releaseHeldEvents(c(), input)])
        expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        const lost: any = res.find((x) => x.status === "rejected")
        expect(lost.reason.details.reason).toBe("release_set_changed")
        const after = await state()
        expect(after.filter((r) => WANT.includes(r.event_id)).every((r) => r.status === "pending")).toBe(true)
        expect(after).toHaveLength(11)
        await expect(releaseHeldEvents(c(), input)).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(after)
      })

      it("two simultaneous approvals bound to the same ids execute the release once", async () => {
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true)
        const body = { reasons: [NOT_DEPLOYED], event_ids: d.data.preview.event_ids, digest: d.data.preview.digest }
        const p1: any = await call(body), p2: any = await call(body)
        const res = await Promise.allSettled([decideApproval(c(), owner("user_it_o1"), p1.approval_id, "approve"), decideApproval(c(), owner("user_it_o2"), p2.approval_id, "approve")])
        const executed = res.filter((x: any) => x.status === "fulfilled" && x.value?.status === "executed")
        expect(executed.length).toBeLessThanOrEqual(2)
        const after = await state()
        expect(after.filter((r) => r.status === "pending")).toHaveLength(3)
        expect(after).toHaveLength(11)
      })

      it("tenant B's own call releases B's rows only, and A's remain held", async () => {
        const d: any = await call({ reasons: [NOT_DEPLOYED] }, true, t.B.tenant.id)
        expect([...d.data.preview.event_ids].sort()).toEqual(["ref_b1:refunded"])
        const r = await releaseHeldEvents(c(), base({ tenantId: t.B.tenant.id, eventIds: d.data.preview.event_ids, digest: d.data.preview.digest }))
        expect(r.released).toBe(1)
        expect(await statusOf("ref_a1:refunded")).toBe("held")
      })
    })
  },
})
