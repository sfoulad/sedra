import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { buildCancelledEvent, buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { withCreditLock } from "../../src/lib/foulad/erp/credit-lock"

jest.setTimeout(480 * 1000)

/**
 * Release of a credit_note_open hold: the assessment (related payment.refunded rows) is part of the protected release transaction and of the
 * final guarded write. Real PostgreSQL; the release runs through a container whose connection pauses at an exact statement (a barrier), while
 * a second connection changes the related refunds. Nothing is delivered to a gateway.
 *
 * Labels: tests titled "[#439]" prove protection that #434 alone does not give (each fails when its piece is reverted: the guard, the bounded
 * single-deadline share-lock wait, the full id-ordered locking); tests titled "[#434 regression]" pass on #434 alone and pin its behaviour. The
 * "[known limit]" test documents what no design can close for a writer that skips the order credit lock: every production inserter of a
 * payment.refunded outbox row takes it (emitPaymentRefunded, the external-refund record/confirm paths, offline refunds and reversals, the webhook locks,
 * supersede), so this limit is not reachable from production code.
 *
 * Oracle independent of the release code: a DEFERRED constraint trigger (fires at commit, fresh snapshot) records every held -> pending move of
 * a credit-note hold that commits while a related refund still waits / is dead-lettered / none is applied, into cnh_violation.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("credit_note_open release: assessment inside the protected transaction (real PostgreSQL)", () => {
      const HELD = "erp_credit_note_open"
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD}:order.cancelled` } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let seq = 0
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
      const WAITING = ["pending", "sent", "held", "failed_permanent"]

      // Seeded generator: a failing interleaving can be replayed with the same seed.
      const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)

      const refundEvent = (refundId: string, orderId: string) => { const b: any = buildRefundedEvent({ id: refundId, amount: 5, created_at: new Date() }, orderId, "bhd", {}); expect(b.ok).toBe(true); return b.event }
      const cancelEvent = (orderId: string) => { const b: any = buildCancelledEvent({ id: orderId, currency_code: "bhd", canceled_at: new Date() }, {}); expect(b.ok).toBe(true); return b.event }

      type RefundSpec = { id: string; status: string }
      /** A credit-note hold of a fresh order with its related refund rows (status as given). */
      const scenario = async (refunds: RefundSpec[] = [{ id: "r1", status: "applied" }], opts: { nextAttemptAt?: Date; tenant?: string } = {}) => {
        const tenant = opts.tenant ?? t.A.tenant.id
        // A real Medusa order with a live applied invoice row: the release revalidates the held cancellation against both (release-revalidate.ts).
        const tenantObj = [t.A, ...Object.values(t).filter((x: any) => x?.tenant)].find((x: any) => x.tenant.id === tenant)
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenantObj.region_id, sales_channel_id: tenantObj.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }] } as any })
        const orderId = (result as any).id as string
        void ++seq
        const biz = await ensureErpBusiness(c(), tenant, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        const inv = { type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] }
        await erp().createErpOutboxEvents([{ tenant_id: tenant, erp_business_id: biz.erp_business_id, depends_on: [], attempts: 0, event_id: inv.event_id, type: "order.invoiced", source_id: orderId, payload: inv, status: "applied", next_attempt_at: new Date(), meta: { core: { expected_invoice_total: 10 } } }])
        const cn = cancelEvent(orderId)
        const base = { tenant_id: tenant, erp_business_id: biz.erp_business_id, depends_on: [], attempts: 0 }
        const [hold] = await erp().createErpOutboxEvents([{
          ...base, event_id: cn.event_id, type: "order.cancelled", source_id: orderId, payload: cn, status: "held", last_error_reason: HELD, next_attempt_at: opts.nextAttemptAt ?? new Date(),
          meta: { erp_code: "credit_note_open", erp_hold: { code: "credit_note_open", reason: HELD, episode: 1, since: new Date().toISOString(), original_event_id: cn.event_id, blocking: { kind: "related_refund", order_id: orderId, resolved_by_type: "payment.refunded", named_by_erp: false }, applied_at_hold: [], waiting_on: [], eligible: false, revalidated_at: null, resolved_by: [] } },
        }])
        const rrows: any[] = []
        for (const r of refunds) rrows.push(await addRefund(tenant, orderId, `${orderId}_${r.id}`, r.status, biz.erp_business_id))
        return { tenant, orderId, cn, hold, refunds: rrows, biz }
      }
      const addRefund = async (tenant: string, orderId: string, refundId: string, status: string, erpBusinessId: string) => {
        const ev = refundEvent(refundId, orderId)
        const [row] = await erp().createErpOutboxEvents([{ tenant_id: tenant, erp_business_id: erpBusinessId, depends_on: [], attempts: 0, event_id: ev.event_id, type: "payment.refunded", source_id: refundId, payload: ev, status, next_attempt_at: new Date(), meta: {} }])
        return row
      }
      const cleanup = async (orderId: string) => { await pg().raw("update foulad_erp_outbox set deleted_at = now() where payload->>'order_id' = ?", [orderId]) }
      const row = async (eventId: string) => (await pg().raw("select id, status, last_error_reason, next_attempt_at from foulad_erp_outbox where event_id = ? and deleted_at is null", [eventId])).rows[0]
      const setStatus = (id: string, status: string) => pg().raw("update foulad_erp_outbox set status = ?, updated_at = now() where id = ?", [status, id])
      const reasonOf = async (p: Promise<unknown>) => { try { await p; return null } catch (e: any) { return e?.details?.reason ?? e?.reason ?? e?.code ?? e?.message } }

      const preview = (tenant: string, o: any = {}) => releaseHeldEvents(c(), { tenantId: tenant, reasons: [HELD], env: ON, dryRun: true, ...o })

      type Stmt = { via: "trx" | "pool"; sql: string }
      /**
       * A container whose connection reports every statement of the release to `hook` before running it (a barrier or jitter point), on the
       * release transaction ("trx") and on the shared pool ("pool"). Everything else resolves to the real container.
       */
      const hooked = (hook: (s: Stmt) => Promise<void>, after?: (s: Stmt) => Promise<void>) => {
        const real = c(), rpg = pg()
        const wrap = (target: any, via: "trx" | "pool") => new Proxy(target, {
          get: (o, k) => (k === "raw" ? async (sql: string, ...a: any[]) => { await hook({ via, sql: String(sql) }); const out = await o.raw(sql, ...a); if (after) await after({ via, sql: String(sql) }); return out }
            : k === "transaction" ? (fn: any, ...r: any[]) => o.transaction((trx: any) => fn(wrap(trx, "trx")), ...r)
            : typeof o[k] === "function" ? o[k].bind(o) : o[k]),
        })
        const wpg = wrap(rpg, "pool")
        return { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? wpg : real.resolve(k)) } as any
      }
      const WRITE = /^\s*update foulad_erp_outbox set status = 'pending'/
      /** Pauses the release just before its guarded UPDATE: `reached` resolves when it is there, `open()` lets it continue. */
      const barrier = () => {
        let reach!: () => void, openIt!: () => void
        const reached = new Promise<void>((r) => (reach = r)), opened = new Promise<void>((r) => (openIt = r))
        const log: Stmt[] = []
        return { reached, open: openIt, log, hook: async (s: Stmt) => { log.push(s); if (WRITE.test(s.sql)) { reach(); await Promise.race([opened, sleep(15000)]) } } }
      }
      const runRelease = (cont: any, tenant: string, ids: string[], digest: string, extra: any = {}) => releaseHeldEvents(cont, { tenantId: tenant, reasons: [HELD], env: ON, eventIds: ids, digest, now: new Date(), ...extra })

      beforeAll(async () => {
        await pg().raw(`create table if not exists cnh_violation (id serial primary key, event_id text, waiting int, applied int)`)
        await pg().raw(`create or replace function cnh_check() returns trigger language plpgsql as $f$
          declare w int; a int;
          begin
            if old.status = 'held' and new.status = 'pending' and old.type = 'order.cancelled' and old.last_error_reason = 'erp_credit_note_open' then
              select count(*) filter (where r.status in ('pending','sent','held','failed_permanent')), count(*) filter (where r.status = 'applied') into w, a
                from foulad_erp_outbox r where r.tenant_id = new.tenant_id and r.deleted_at is null and r.type = 'payment.refunded' and r.payload->>'order_id' = new.payload->>'order_id';
              if w > 0 or a = 0 then insert into cnh_violation (event_id, waiting, applied) values (new.event_id, w, a); end if;
            end if;
            return null;
          end $f$`)
        await pg().raw(`create constraint trigger cnh_check_t after update on foulad_erp_outbox deferrable initially deferred for each row execute function cnh_check()`)
      })

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
          await setErpProvisioningState(c(), r.tenant.id, "ready")
          return r
        }
        t.A = await mk("erp-cnh-a")
        await pg().raw("truncate cnh_violation")
      })

      const violations = async () => (await pg().raw("select event_id, waiting, applied from cnh_violation")).rows

      it("[#434 regression] oracle self-check: the deferred trigger records a hold that commits while a related refund waits (so a clean run proves something)", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }, { id: "r2", status: "pending" }])
        await pg().raw("update foulad_erp_outbox set status = 'pending' where id = ?", [s.hold.id])   // not through the release: a stale move
        expect((await violations()).map((v: any) => v.event_id)).toEqual([s.cn.event_id])
        await cleanup(s.orderId)
      })

      it("[#434 regression] baseline: a hold whose related refund was applied is released, the schedule becomes due now, the payload is untouched", async () => {
        const later = new Date(Date.now() + 3600e3)
        const s = await scenario([{ id: "r1", status: "applied" }], { nextAttemptAt: later })
        const p = await preview(s.tenant)
        expect(p.event_ids).toEqual([s.cn.event_id])
        const now = new Date()
        const out = await runRelease(c(), s.tenant, p.event_ids, p.digest, { now })
        expect(out.released).toBe(1)
        const r = await row(s.cn.event_id)
        expect(r.status).toBe("pending")
        expect(new Date(r.next_attempt_at).getTime()).toBe(now.getTime())   // credit-note-open hold: due now, never the stale stored backoff
        expect((await violations())).toEqual([])
        await cleanup(s.orderId)
      })

      it("[#439] lock order: order credit lock, then the bound rows FOR UPDATE, then ALL related refund rows FOR SHARE in id order (no row limit), then the assessment read on the SAME transaction (again before the write), then the guarded write", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }, { id: "r2", status: "skipped" }])
        const p = await preview(s.tenant)
        const b = barrier()
        const run = runRelease(hooked(b.hook), s.tenant, p.event_ids, p.digest)
        await b.reached
        b.open()
        expect((await run).released).toBe(1)
        const seen = b.log.filter((x) => x.via === "trx").map((x) => x.sql.replace(/\s+/g, " ").trim())
        const idx = (re: RegExp, from = 0) => seen.findIndex((x, i) => i >= from && re.test(x))
        const share = /type = 'payment.refunded' and payload->>'order_id' in|type = 'payment.refunded' and payload->>'order_id' = \? order by id for share$/
        const assess = /^select event_id, status from foulad_erp_outbox/
        const iAdvisory = idx(/pg_advisory_xact_lock/), iBound = idx(/event_id in .* order by id for update/), iShare = idx(/order by id for share$/), iAssess = idx(assess, iShare), iWrite = idx(/^update foulad_erp_outbox set status = 'pending'/)
        expect([iAdvisory, iBound, iShare, iAssess, iWrite].every((i) => i >= 0)).toBe(true)
        expect(iAdvisory).toBeLessThan(iBound)
        expect(iBound).toBeLessThan(iShare)
        expect(iShare).toBeLessThan(iAssess)
        expect(iAssess).toBeLessThan(iWrite)
        expect(seen.filter((x) => /order by id for share$/.test(x)).length).toBeGreaterThanOrEqual(2)   // locked and judged again immediately before the writes
        expect(seen.filter((x) => assess.test(x) && /limit 200/.test(x))).toEqual([])                  // no 200-row cap on the release transaction
        void share
        expect(b.log.filter((x) => x.via === "pool" && assess.test(x.sql.trim()))).toEqual([])
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      it("[#439] more than 200 related refunds are all share-locked: a refund beyond the 200th cannot move while the release decides", async () => {
        const s = await scenario([{ id: "r0", status: "applied" }])
        for (let i = 0; i < 210; i++) await addRefund(s.tenant, s.orderId, `${s.orderId}_bulk${i}`, "applied", s.biz.erp_business_id)
        const last = (await pg().raw("select id from foulad_erp_outbox where payload->>'order_id' = ? and type = 'payment.refunded' and deleted_at is null order by id desc limit 1", [s.orderId])).rows[0].id
        const p = await preview(s.tenant)
        const b = barrier()
        const run = runRelease(hooked(b.hook), s.tenant, p.event_ids, p.digest)
        await Promise.race([b.reached, run.then((r) => { throw new Error(`release ended before the write: ${JSON.stringify(r)}`) })])
        let done = false
        const writer = setStatus(last, "pending").then(() => { done = true })
        await sleep(500)
        expect(done).toBe(false)
        b.open()
        expect((await run).released).toBe(1)
        await writer
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      it("[known limit] a related refund inserted by a writer that holds NO order credit lock and commits after the guarded UPDATE but before the release commits is not seen (commit order: before the release)", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }])
        const p = await preview(s.tenant)
        // The insert runs right after the release's guarded UPDATE statement, on another connection, and commits before the release does.
        const run = runRelease(hooked(async () => {}, async (st) => { if (WRITE.test(st.sql)) await addRefund(s.tenant, s.orderId, `${s.orderId}_skiplock`, "pending", s.biz.erp_business_id) }), s.tenant, p.event_ids, p.digest)
        expect((await run).released).toBe(1)
        expect((await row(s.cn.event_id)).status).toBe("pending")
        expect((await pg().raw("select count(*)::int as n from foulad_erp_outbox where payload->>'order_id' = ? and type = 'payment.refunded' and status = 'pending' and deleted_at is null", [s.orderId])).rows[0].n).toBe(1)
        // Pinned so a change of this window is noticed: the independent oracle sees it (consequence: ERP answers credit_note_open again, the cancellation is held again).
        expect((await violations()).map((v: any) => v.event_id)).toEqual([s.cn.event_id])
        await pg().raw("truncate cnh_violation")
        await cleanup(s.orderId)
      })

      it("[#439] a related refund NEWLY ENQUEUED (by a writer holding no lock) between the assessment and the write voids the release: release_set_changed, nothing released", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }])
        const p = await preview(s.tenant)
        const b = barrier()
        const run = runRelease(hooked(b.hook), s.tenant, p.event_ids, p.digest)
        await b.reached
        await addRefund(s.tenant, s.orderId, `${s.orderId}_late`, "pending", s.biz.erp_business_id)   // committed on another connection, no order credit lock
        b.open()
        expect(await reasonOf(run)).toBe("release_set_changed")
        expect((await row(s.cn.event_id)).status).toBe("held")
        expect((await row(s.cn.event_id)).last_error_reason).toBe(HELD)
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      for (const to of ["pending", "failed_permanent", "held", "sent"] as const) {
        it(`[#434 regression] a related refund moving to ${to} (writer takes no order lock) waits for the release: serialised after it, never a stale release`, async () => {
          const s = await scenario([{ id: "r1", status: "applied" }])
          const p = await preview(s.tenant)
          const b = barrier()
          const run = runRelease(hooked(b.hook), s.tenant, p.event_ids, p.digest)
          await b.reached
          let writerDone = false
          const writer = setStatus(s.refunds[0].id, to).then(() => { writerDone = true })
          await sleep(500)
          expect(writerDone).toBe(false)             // blocked by the row lock held for the release decision
          b.open()
          expect((await run).released).toBe(1)
          await writer
          expect(writerDone).toBe(true)
          expect((await row(s.cn.event_id)).status).toBe("pending")   // the decision was made on the state before the writer; the writer came after
          expect(await violations()).toEqual([])
          await cleanup(s.orderId)
        })
      }

      it("[#434 regression] the opposite interleaving: a refund that moved BEFORE the release locked it is seen by the assessment (hold stays, release_set_changed)", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }])
        const p = await preview(s.tenant)
        await setStatus(s.refunds[0].id, "pending")
        expect(await reasonOf(runRelease(c(), s.tenant, p.event_ids, p.digest))).toBe("release_set_changed")
        expect((await row(s.cn.event_id)).status).toBe("held")
        await cleanup(s.orderId)
      })

      it("[#434 regression] delivery worker: a claim never waits on or breaks the release (it skips rows the release holds); a refund sent but not yet applied keeps the hold from releasing until the worker applies it", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }, { id: "r2", status: "pending" }])
        // The worker claims r2 (pending -> sent) and the gateway call is held open: the hold must not be released on the stale "applied only" view.
        let reachSend!: () => void, finish!: () => void
        const inSend = new Promise<void>((r) => (reachSend = r)), done = new Promise<void>((r) => (finish = r))
        const slow: Sender = async (_cfg, _b, req) => { reachSend(); await done; return { kind: "applied", document: `ACC-${String(req.event.event_id).length}`, status: 200, duplicate: false } }
        const pass = deliverDue(c(), { env: ON, config: CFG, send: slow })
        await inSend
        expect((await row(s.refunds[1].event_id)).status).toBe("sent")
        const mid = await preview(s.tenant)
        expect(mid.event_ids).toEqual([])
        expect(mid.blocked[0]).toMatchObject({ event_id: s.cn.event_id, detail: "credit_note:related_refund_waiting" })
        finish()
        await pass
        expect((await row(s.refunds[1].event_id)).status).toBe("applied")
        // The worker's claim while a release holds the related rows: it skips them (FOR UPDATE SKIP LOCKED), no wait and no deadlock.
        await setStatus(s.refunds[1].id, "skipped")
        const p = await preview(s.tenant)
        expect(p.event_ids).toEqual([s.cn.event_id])
        const b = barrier()
        const run = runRelease(hooked(b.hook), s.tenant, p.event_ids, p.digest)
        try {
          await b.reached
          const t0 = Date.now()
          const claimed = await deliverDue(c(), { env: ON, config: CFG, send: slow })
          expect(Date.now() - t0).toBeLessThan(3000)
          expect(claimed.claimed).toBe(0)
        } finally { b.open() }
        expect((await run).released).toBe(1)
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      it("[#439] lock timeout: a writer that keeps a related refund row locked past the bounded wait makes the release refuse with the retryable refund_in_progress, nothing written", async () => {
        const s = await scenario([{ id: "r1", status: "applied" }])
        const p = await preview(s.tenant)
        let hold!: () => void, locked!: () => void
        const release = new Promise<void>((r) => (hold = r)), isLocked = new Promise<void>((r) => (locked = r))
        const writer = pg().transaction(async (trx: any) => { await trx.raw("update foulad_erp_outbox set updated_at = now() where id = ?", [s.refunds[0].id]); locked(); await release })
        await isLocked
        const t0 = Date.now()
        let reason: any
        const run = reasonOf(runRelease(c(), s.tenant, p.event_ids, p.digest))
        try { reason = await Promise.race([run, sleep(9000).then(() => "still_waiting_unbounded")]) } finally { hold(); await writer; await run }
        expect(reason).toBe("refund_in_progress")
        expect(Date.now() - t0).toBeLessThan(15000)
        expect((await row(s.cn.event_id)).status).toBe("held")
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      it("[#439] one total deadline: two orders whose related rows are each held for less than the wait bound, one after the other, do not add up to a long wait; the release refuses with refund_in_progress once the single deadline passes", async () => {
        const a = await scenario([{ id: "r1", status: "applied" }])
        const b = await scenario([{ id: "r1", status: "applied" }])
        const p = await preview(a.tenant)
        expect(p.event_ids).toEqual(expect.arrayContaining([a.cn.event_id, b.cn.event_id]))
        const holdRow = (id: string, ms: number) => { let at!: () => void; const got = new Promise<void>((r) => (at = r)); const done = pg().transaction(async (trx: any) => { await trx.raw("update foulad_erp_outbox set updated_at = now() where id = ?", [id]); at(); await sleep(ms) }); return { got, done } }
        // The release locks the orders in id order of their rows; hold both related rows, the first for 2.5 s and the second for 6 s (a per-statement bound of 4 s would accept
        // both waits and the release would wait about 6 s in total while holding both order locks).
        const h1 = holdRow(a.refunds[0].id, 2500), h2 = holdRow(b.refunds[0].id, 6000)
        await Promise.all([h1.got, h2.got])
        const t0 = Date.now()
        const reason = await reasonOf(runRelease(c(), a.tenant, p.event_ids, p.digest))
        const took = Date.now() - t0
        await Promise.all([h1.done, h2.done])
        expect(reason).toBe("refund_in_progress")
        expect(took).toBeLessThan(5500)
        expect((await row(a.cn.event_id)).status).toBe("held")
        expect((await row(b.cn.event_id)).status).toBe("held")
        await cleanup(a.orderId)
        await cleanup(b.orderId)
      })

      it("[#439] both lock orders: emitters' order (order lock, then the row) serialises behind the release; the inverse (row first, then the order lock) is a real cycle that Postgres breaks: one side aborts, bounded time, never a stale release", async () => {
        // Same order as the release: the writer waits on the order lock the release holds, then runs after it.
        const a = await scenario([{ id: "r1", status: "applied" }])
        const pa = await preview(a.tenant)
        const ba = barrier()
        const runA = runRelease(hooked(ba.hook), a.tenant, pa.event_ids, pa.digest)
        let emitterDone = false
        let emitter: Promise<void> = Promise.resolve()
        try {
          await ba.reached
          emitter = withCreditLock(c(), a.tenant, a.orderId, async () => { await setStatus(a.refunds[0].id, "pending") }, 20000).then(() => { emitterDone = true })
          await sleep(400)
          expect(emitterDone).toBe(false)
        } finally { ba.open() }
        expect((await runA).released).toBe(1)
        await emitter
        expect(emitterDone).toBe(true)
        await cleanup(a.orderId)

        // Inverse order: the writer's transaction holds the refund row first; the release (advisory lock taken, then waiting for that row) and the writer (now asking for the advisory lock) form a cycle.
        const s = await scenario([{ id: "r1", status: "applied" }])
        const ps = await preview(s.tenant)
        let rowLocked!: () => void, askLock!: () => void
        const isLocked = new Promise<void>((r) => (rowLocked = r)), go = new Promise<void>((r) => (askLock = r))
        const inverse = pg().transaction(async (trx: any) => {
          await trx.raw("update foulad_erp_outbox set updated_at = now() where id = ?", [s.refunds[0].id])
          rowLocked()
          await go
          await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:order-credit:${s.tenant}:${s.orderId}`])
        }).then(() => "inverse-done", (e: any) => `inverse-error:${e?.code}`)
        await isLocked
        const started = Date.now()
        const runS = reasonOf(runRelease(c(), s.tenant, ps.event_ids, ps.digest)).then((r) => r ?? "released")
        await sleep(500)       // the release now holds the advisory lock and waits for the row
        askLock()
        const [relOutcome, invOutcome] = await Promise.all([runS, inverse])
        expect(Date.now() - started).toBeLessThan(30000)
        // Exactly one side is the deadlock victim: the release (retryable refusal) or the writer (40P01); the other completes.
        expect([relOutcome === "refund_in_progress", invOutcome === "inverse-error:40P01"].filter(Boolean)).toHaveLength(1)
        if (relOutcome === "released") expect((await row(s.cn.event_id)).status).toBe("pending")
        else expect((await row(s.cn.event_id)).status).toBe("held")
        expect(await violations()).toEqual([])
        await cleanup(s.orderId)
      })

      it("[#439 + #434] randomised interleavings: parallel releases, refund status flips, delivery passes and locked emitters never produce a stale release, a double release or a deadlock", async () => {
        const ITER = Number(process.env.SEDRA_CNH_ITER ?? 30)
        const seed = Number(process.env.SEDRA_CNH_SEED ?? Date.now() % 1e6)
        const rand = rng(seed)
        const send: Sender = async (_cfg, _b, req) => ({ kind: "applied", document: `ACC-${String(req.event.event_id).length}`, status: 200, duplicate: false })
        const errors: string[] = []
        const anomalies: string[] = []
        let released = 0, refused = 0
        for (let i = 0; i < ITER; i++) {
          const nRef = 1 + Math.floor(rand() * 3)
          const s = await scenario(Array.from({ length: nRef }, (_, j) => ({ id: `r${j}`, status: j === 0 || rand() < 0.4 ? "applied" : (["pending", "sent", "skipped"] as const)[Math.floor(rand() * 3)] })))
          const s2 = await scenario([{ id: "r1", status: "applied" }])      // a second order in the same bound set: lock order over two orders
          // Both holds of the tenant that are eligible now form the bound set (two orders: the lock order over several orders).
          const bound = await preview(s.tenant)
          const jitter = async () => { await sleep(Math.floor(rand() * 12)) }
          const inject = rand() < 0.5
          let injected = false
          const hook = async (st: Stmt) => {
            await jitter()
            if (WRITE.test(st.sql)) {
              await sleep(Math.floor(rand() * 40))
              // A related refund inserted WITHOUT the order lock, committed right before the first guarded UPDATE of this iteration: only the guard can stop it.
              if (inject && !injected) { injected = true; await addRefund(s.tenant, s.orderId, `${s.orderId}_nolock`, "pending", s.biz.erp_business_id) }
            }
          }   // widest at the decisive point: between the assessment and the write
          const md5Before = Object.fromEntries((await pg().raw("select event_id, md5(payload::text) as m from foulad_erp_outbox where event_id in (?, ?)", [s.cn.event_id, s2.cn.event_id])).rows.map((r: any) => [r.event_id, r.m]))
          const K = 2 + Math.floor(rand() * 3)
          const rels = Array.from({ length: K }, (_, j) => (async () => {
            await sleep(Math.floor(rand() * 25))
            const order = j % 2 ? [...bound.event_ids].reverse() : bound.event_ids   // opposite id orders in parallel
            return runRelease(hooked(hook), s.tenant, order, bound.digest, { now: new Date() })
          })())
          const writers: Promise<unknown>[] = []
          const nW = 2 + Math.floor(rand() * 4)
          for (let w = 0; w < nW; w++) {
            const kind = rand() < 0.7 ? 0 : 1 + Math.floor(rand() * 2)
            const target = rand() < 0.5 ? s.refunds[0] : [...s.refunds, ...s2.refunds][Math.floor(rand() * (s.refunds.length + s2.refunds.length))]
            const to = (["pending", "sent", "failed_permanent", "held", "applied"] as const)[Math.floor(rand() * 5)]
            writers.push((async () => {
              await sleep(Math.floor(rand() * 60))
              if (kind === 0) await setStatus(target.id, to)
              else if (kind === 1) await deliverDue(c(), { env: ON, config: CFG, send })
              else await withCreditLock(c(), s.tenant, s.orderId, async () => { await addRefund(s.tenant, s.orderId, `${s.orderId}_e${w}`, "pending", s.biz.erp_business_id) }, 20000)
            })())
          }
          const res = await Promise.allSettled([...rels, ...writers])
          for (const r of res.slice(0, K)) {
            if (r.status === "fulfilled") released += (r.value as any).released
            else {
              refused++
              const reason = await reasonOf(Promise.reject((r as any).reason))
              if (!["release_set_changed", "refund_in_progress"].includes(String(reason))) errors.push(`release: ${reason}`)
            }
          }
          for (const r of res.slice(K)) if (r.status === "rejected") errors.push(`writer: ${(r as any).reason?.code ?? (r as any).reason?.message}`)
          const wins = res.slice(0, K).filter((r) => r.status === "fulfilled").map((r: any) => r.value.event_ids as string[])
          for (const x of [s, s2]) {
            const h = await row(x.cn.event_id)
            const n = wins.filter((ids) => ids.includes(x.cn.event_id)).length
            const rowsOf = (await pg().raw("select md5(payload::text) as m from foulad_erp_outbox where event_id = ? and deleted_at is null", [x.cn.event_id])).rows
            if (injected && x === s && bound.event_ids.includes(s.cn.event_id) && n > 0) anomalies.push(`release despite a lock-free related refund committed before its guarded UPDATE ${x.cn.event_id}`)   // fails with the guard removed
            if (n > 1) anomalies.push(`double release ${x.cn.event_id}: ${n}`)                       // a second send of the credit would credit twice
            if ((h.status !== "held") !== (n === 1)) anomalies.push(`status/${n} mismatch ${x.cn.event_id}: ${h.status}`)
            if (rowsOf.length !== 1 || rowsOf[0].m !== md5Before[x.cn.event_id]) anomalies.push(`row or payload changed ${x.cn.event_id}`)
            await cleanup(x.orderId)
          }
        }
        if (process.env.SEDRA_CNH_DEBUG) console.error(`CNH_STATS ${JSON.stringify({ seed, released, refused, anomalies: anomalies.length, errors: errors.length, violations: (await violations()).length })}`)
        expect({ anomalies, seed }).toEqual({ anomalies: [], seed })
        expect({ errors, seed }).toEqual({ errors: [], seed })
        expect({ violations: await violations(), seed }).toEqual({ violations: [], seed })
        expect(released).toBeGreaterThan(0)
        expect(refused).toBeGreaterThan(0)
      })
    })
  },
})
