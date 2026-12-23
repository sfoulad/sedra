import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { recordPurchasing } from "../../src/lib/foulad/erp/purchasing"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"

jest.setTimeout(240 * 1000)

const PROC = "erp_procurement_unconfirmed"
const ALLOW = `${PROC}:purchase_order.create|purchase_order.opened|purchase_order.updated|purchase_order.cancelled|purchase_order.received|purchase.invoiced`

/**
 * Held purchase orders on real Postgres with a stub sender (no ERP is contacted): every purchase_order.* row and a bill that names an
 * order is stored held and never claimed; flipping SEDRA_ERP_PROCUREMENT never leaves a pending dependant behind a held row; a human-approved
 * release (accounting.release_held, called here at its function boundary with an explicit env) moves the chain in dependency order, all or none,
 * with the payload bytes untouched; and delivery then follows the dependencies.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("held purchase orders (real PostgreSQL)", () => {
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let seq = 0
      const OFF: any = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_PROCUREMENT: "" }
      const ON: any = { ...OFF, SEDRA_ERP_PROCUREMENT: "1" }
      const ctx = (key: string, tenantId = t.A.tenant.id): any => ({ container: c(), actor: { type: "user", id: `user_it_po_${seq}` }, tenantId, requestId: `req_it_po_${seq}`, idempotencyKey: `${key}-${seq}` })
      const rec = (key: string, kind: any, input: any, env: any) => recordPurchasing(ctx(key), kind, input, env) as Promise<any>
      const order = { date: "2026-12-10", required_by: "2026-12-20", supplier_id: "sup_1", supplier_name: "Gulf Supplies WLL", lines: [{ sku: "SYN-WIDGET", qty: "6", price: "2.5" }] }
      const bill = (po: string, no = "B-1") => ({ date: "2026-12-12", supplier_id: "sup_1", bill_no: no, lines: [{ sku: "SYN-WIDGET", qty: "4", price: "2.500" }], purchase_order_event_id: po })
      const all = async () => (await pg().raw("select event_id, type, status, last_error_reason, depends_on, attempts, md5(payload::text) as md5, meta from foulad_erp_outbox where tenant_id = ? order by created_at, id", [t.A.tenant.id])).rows as any[]
      /** No pending or sent row may wait for a held row: delivery waits for every dependency to be applied. */
      const orphans = async () => (await all()).filter((r) => ["pending", "sent"].includes(r.status) && (r.depends_on ?? []).some((d: string) => (rowsNow.find((x) => x.event_id === d) ?? {}).status === "held"))
      let rowsNow: any[] = []
      const refresh = async () => { rowsNow = await all(); return rowsNow }

      beforeEach(async () => {
        seq++
        const r = await provisionTenant(c(), { handle: `po-held-${seq}`, name: `po-held-${seq}` })
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        t.A = r
      })

      const heldChain = async (env: any = OFF) => {
        const po = await rec("po-create", "purchase_order.create", order, env)
        const op = await rec("po-open", "purchase_order.opened", { po_id: po.event_id }, env)
        const up = await rec("po-update", "purchase_order.updated", { po_id: po.event_id, required_by: "2026-12-25" }, env)
        const rc = await rec("po-recv", "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "SYN-WIDGET", quantity: "4" }] }, env)
        const bl = await rec("po-bill", "purchase.invoiced", bill(po.event_id), env)
        return { po, op, up, rc, bl, ids: [po, op, up, rc, bl].map((x) => x.event_id) }
      }

      it("stores the whole chain held (bill included) with exact decimal strings, and a held row is never claimed or sent, even with the flag on", async () => {
        const ch = await heldChain()
        const rows = await refresh()
        expect(rows.map((r) => r.status)).toEqual(["held", "held", "held", "held", "held"])
        expect(new Set(rows.map((r) => r.last_error_reason))).toEqual(new Set([PROC]))
        expect(rows.every((r) => r.meta?.procurement)).toBe(true)
        expect(rows.find((r) => r.event_id === ch.bl.event_id)!.depends_on).toEqual([ch.po.event_id, ch.op.event_id])
        const money = (await pg().raw("select payload->'lines'->0 as l, jsonb_typeof(payload->'lines'->0->'qty') as qt, jsonb_typeof(payload->'lines'->0->'price') as pt from foulad_erp_outbox where event_id = ?", [ch.po.event_id])).rows[0]
        expect(money).toMatchObject({ l: { sku: "SYN-WIDGET", qty: "6.000", price: "2.500" }, qt: "string", pt: "string" })
        const rcq = (await pg().raw("select payload->'lines'->0->>'quantity' as q, jsonb_typeof(payload->'lines'->0->'quantity') as t from foulad_erp_outbox where event_id = ?", [ch.rc.event_id])).rows[0]
        expect(rcq).toEqual({ q: "4.000", t: "string" })

        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        await pg().raw("update foulad_erp_outbox set next_attempt_at = now() - interval '1 hour' where tenant_id = ?", [t.A.tenant.id])
        const sent: string[] = []
        const send: Sender = async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "X", status: 200, duplicate: false } }
        const s = await deliverDue(c(), { env: ON, config: CFG, send })
        expect(s.claimed).toBe(0)
        expect(sent).toEqual([])
        const after = await all()
        expect(after.map((r) => [r.status, r.attempts])).toEqual(rows.map(() => ["held", 0]))
        expect(after.map((r) => r.md5)).toEqual(rows.map((r) => r.md5))
      })

      it("the same key with the flag turned on returns the held row and never rewrites its payload", async () => {
        const a = await rec("po-create", "purchase_order.create", order, OFF)
        const before = (await all())[0]
        const again = await rec("po-create", "purchase_order.create", order, ON)
        expect(again).toMatchObject({ event_id: a.event_id, duplicate: true })
        await expect(rec("po-create", "purchase_order.create", { ...order, supplier_id: "sup_2" }, ON)).rejects.toMatchObject({ code: "idempotency_conflict" })
        expect(await all()).toEqual([before])
        expect(before).toMatchObject({ status: "held", last_error_reason: PROC })
      })

      it("bill before open is refused (409 purchase_order_not_open), a cancelled order accepts nothing, and nothing is stored by a refusal", async () => {
        const po = await rec("po-create", "purchase_order.create", order, OFF)
        await expect(rec("po-bill", "purchase.invoiced", bill(po.event_id), OFF)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_not_open" } })
        expect(await all()).toHaveLength(1)
        await rec("po-open", "purchase_order.opened", { po_id: po.event_id }, OFF)
        await rec("po-cancel", "purchase_order.cancelled", { po_id: po.event_id }, OFF)
        await expect(rec("po-bill-2", "purchase.invoiced", bill(po.event_id, "B-2"), OFF)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_cancelled" } })
        await expect(rec("po-recv", "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "SYN-WIDGET", quantity: "1" }] }, OFF)).rejects.toMatchObject({ details: { reason: "purchase_order_cancelled" } })
        expect(await all()).toHaveLength(3)
      })

      it("flipping the flag on cannot strand a dependant: steps that wait for held rows are refused, the release moves the chain in order, all or none, and delivery then follows the dependencies", async () => {
        const ch = await heldChain()
        const before = await refresh()
        // Flag now on, rows still held: every new step that would wait for a held row is refused and stores nothing.
        for (const [k, kind, input] of [
          ["f-open", "purchase_order.opened", { po_id: ch.po.event_id }],
          ["f-upd", "purchase_order.updated", { po_id: ch.po.event_id, required_by: "2026-12-30" }],
          ["f-recv", "purchase_order.received", { po_id: ch.po.event_id, received_at: "2026-12-13", lines: [{ sku: "SYN-WIDGET", quantity: "1" }] }],
          ["f-bill", "purchase.invoiced", bill(ch.po.event_id, "B-9")],
        ] as const) {
          await expect(rec(k, kind, input, ON)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_dependency_held" } })
        }
        expect(await all()).toEqual(before)
        expect(await orphans()).toEqual([])

        // Release is refused for a set that does not carry the whole chain: naming only the bill's type leaves it held (its parents are not releasable).
        const narrow = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${PROC}:purchase.invoiced|purchase_order.received` }, dryRun: true })
        expect(narrow.event_ids).toEqual([])
        // Release without the flag is refused for every row.
        const off = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env: { ...OFF, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: ALLOW }, dryRun: true })
        expect(off.event_ids).toEqual([])

        const env = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: ALLOW }
        const d = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env, dryRun: true })
        expect([...d.event_ids].sort()).toEqual([...ch.ids].sort())
        expect(d.event_ids[0]).toBe(ch.po.event_id)
        expect(d.event_ids.indexOf(ch.op.event_id)).toBeLessThan(d.event_ids.indexOf(ch.rc.event_id))
        expect(d.event_ids.indexOf(ch.op.event_id)).toBeLessThan(d.event_ids.indexOf(ch.bl.event_id))
        await expect(releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env, eventIds: d.event_ids.slice(1), digest: d.digest })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await all()).toEqual(before)                                                       // all or none
        const done = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env, eventIds: d.event_ids, digest: d.digest, by: "user_platform" })
        expect(done.released).toBe(5)
        const rel = await refresh()
        expect(rel.map((r) => r.status)).toEqual(["pending", "pending", "pending", "pending", "pending"])
        expect(rel.map((r) => r.md5)).toEqual(before.map((r) => r.md5))                          // payload bytes identical
        expect(await orphans()).toEqual([])

        // Now a new step can be recorded (its dependencies are deliverable), and delivery follows depends_on from the create.
        const late = await rec("f-upd", "purchase_order.updated", { po_id: ch.po.event_id, required_by: "2026-12-30" }, ON)
        expect(late.waits_for).toContain(ch.po.event_id)
        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const sent: string[] = []
        const send: Sender = async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: `D-${sent.length}`, status: 200, duplicate: false } }
        for (let i = 0; i < 8; i++) await deliverDue(c(), { env: ON, config: CFG, send })
        expect(new Set(sent).size).toBe(6)
        const at = (id: string) => sent.indexOf(id)
        expect(at(ch.po.event_id)).toBe(0)
        expect(at(ch.op.event_id)).toBeLessThan(at(ch.rc.event_id))
        expect(at(ch.op.event_id)).toBeLessThan(at(ch.bl.event_id))
        expect(at(ch.po.event_id)).toBeLessThan(at(late.event_id))
        const applied = await erp().listErpOutboxEvents({ tenant_id: t.A.tenant.id, status: ["applied"] }, { take: 20 })
        expect(applied).toHaveLength(6)
      })

      it("a held create that fails release keeps its dependants held: nothing is released without its parent", async () => {
        const ch = await heldChain()
        const env = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${PROC}:purchase_order.create|purchase_order.received|purchase.invoiced` }   // open is not named
        const d = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env, dryRun: true })
        expect(d.event_ids).toEqual([ch.po.event_id])
        const r = await releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [PROC], env, eventIds: d.event_ids, digest: d.digest })
        expect(r.released).toBe(1)
        const rows = await all()
        expect(rows.filter((x) => x.status === "held").map((x) => x.event_id).sort()).toEqual([ch.op.event_id, ch.up.event_id, ch.rc.event_id, ch.bl.event_id].sort())
        // The held update (and open) are still held, so a new step that waits for them is refused rather than left pending behind them.
        await expect(rec("g-upd", "purchase_order.updated", { po_id: ch.po.event_id, required_by: "2026-12-31" }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_dependency_held" } })
        await expect(rec("g-open", "purchase_order.opened", { po_id: ch.po.event_id }, ON)).resolves.toBeTruthy()   // waits only for the released create
        expect(await orphans()).toEqual([])
      })
    })
  },
})
