import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { actorFrom, enqueueErpEvent } from "../../src/lib/foulad/erp/outbox"
import { sendOpeningReceivables } from "../../src/lib/foulad/accounting-setup-opening"
import { runAccountingSetupMigration } from "../../src/lib/foulad/accounting-setup-migration"

jest.setTimeout(240 * 1000)

/**
 * Accounting setup readiness, financial year and books start, opening balances and the migration workflow on real Postgres
 * (no ERP is contacted): default-off writes, the readiness key of accounting.setup_status, balanced and exact-string validation,
 * idempotent deterministic lines against the real unique index, conflicts, tenant isolation, held kinds, the lock after outbox
 * rows exist, and the script workflow's dry run, digest and activation gate.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Accounting setup", () => {
      const t: Record<string, any> = {}
      let n = 0
      let seq = 0
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const who = (tenant: string, role: any = "owner") => ({ type: "user" as const, id: `user_it_setup_${seq}_${tenant}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const run = (tenant: any, handle: string, capability: string, input: any, o: { key?: string; dry_run?: boolean; role?: any } = {}) =>
        invokeCapability(c(), who(tenant.id, o.role), { capability, tenant: handle, input, idempotency_key: o.key ?? `it-setup-${++n}-${Date.now()}`, dry_run: o.dry_run }, { channel: "test" } as any) as Promise<any>
      const set = (lines: any[], as_of = "2026-01-01") => ({ as_of, lines })
      const LINES = [
        { kind: "bank", reference: "BBK", amount: "1000.000" },
        { kind: "payable", reference: "Supplier A", amount: "250.500" },
        { kind: "opening_equity", reference: "Owner", amount: "749.500", side: "credit" },
      ]
      const books = async (tenant: any) => { await run(tenant, tenant.handle, "accounting.setup_configure", { books_start_date: "2026-01-02" }) }
      const on = () => { process.env.SEDRA_ACCOUNTING_SETUP_WRITES = "1" }
      afterEach(() => { delete process.env.SEDRA_ACCOUNTING_SETUP_WRITES; delete process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION })

      beforeEach(async () => {
        seq++
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = (await mk(`setup-a-${seq}`, true)).tenant
        t.B = (await mk(`setup-b-${seq}`, true)).tenant
        t.REAL = (await mk(`setup-real-${seq}`, false)).tenant
        // A live merchant (not a test or QA business, demo data off): the case the platform activation flags decide.
        const live = (await mk(`setup-live-${seq}`, false)).tenant
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: live.id, settings: { ...(live.settings ?? {}), demo_data: false } })
        t.LIVE = live
      })

      it("writes are refused while the switch is off; readiness is always readable and additive", async () => {
        const w: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "07-01" })
        expect(w.error).toMatchObject({ code: "conflict", details: { reason: "accounting_setup_writes_disabled" } })
        const cap: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES))
        expect(cap.error).toMatchObject({ code: "conflict", details: { reason: "accounting_setup_writes_disabled" } })
        expect(await erp().listErpOpeningBalances({}, { take: 5 })).toHaveLength(0)
        const s: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        expect(s.data.readiness).toMatchObject({ writes_enabled: false, erp_provisioning: { state: "none" }, opening_balances: { state: "not_started" }, vat: { registered: false } })
        expect(s.data).toHaveProperty("state")
        // While writes are off the merchant cannot clear the date blockers, so they are not listed.
        expect(s.data.readiness.blocking_reasons.map((b: any) => b.code)).not.toContain("books_start_not_set")
        on()
        const s2: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        expect(s2.data.readiness.blocking_reasons.map((b: any) => b.code)).toEqual(expect.arrayContaining(["books_start_not_set", "financial_year_not_set"]))
      })

      it("setup status and sync status tell one story: a business with the activation flags OFF is never reported as synced, and both say the same", async () => {
        delete process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION
        const setup: any = await run(t.REAL, t.REAL.handle, "accounting.setup_status", {})
        const sync: any = await run(t.REAL, t.REAL.handle, "accounting.sync_status", {})
        expect(setup.ok).toBe(true)
        expect(sync.ok).toBe(true)
        expect(setup.data.state).toBe("not_eligible")
        expect(sync.data.provisioning.state).toBe("none")
        // A provisioned business that is not live yet is not available for accounting.
        expect(setup.data.overall).toMatchObject({ code: "not_eligible", needs_action: false, syncing_to_ledger: false })
        expect(sync.data.overall).toEqual(setup.data.overall)
        // A live merchant with the real-merchant activation flag OFF (the default): not switched on, nothing syncing, same words in both.
        const liveSetup: any = await run(t.LIVE, t.LIVE.handle, "accounting.setup_status", {})
        const liveSync: any = await run(t.LIVE, t.LIVE.handle, "accounting.sync_status", {})
        expect(liveSetup.data).toMatchObject({ state: "not_eligible", reason: "paused" })
        expect(liveSetup.data.overall).toMatchObject({ code: "not_activated", needs_action: false, syncing_to_ledger: false })
        expect(liveSync.data.overall).toEqual(liveSetup.data.overall)
        expect(liveSync.data.provisioning.state).toBe("none")
        expect(liveSetup.data.overall.next_step.en).toMatch(/Nothing to do/)
        expect(setup.data.overall.message.en).toBeTruthy()
        expect(setup.data.overall.message.ar).toBeTruthy()
        // A test business with the same flags is judged by the same function and also agrees in both.
        const a: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        const b: any = await run(t.A, t.A.handle, "accounting.sync_status", {})
        expect(b.data.overall).toEqual(a.data.overall)
      })

      it("configures the financial year and books start, then readiness completes the date blockers", async () => {
        on()
        const dry: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "07-01", books_start_date: "2026-01-01" }, { dry_run: true })
        expect(dry.error).toBeUndefined()
        expect((await run(t.A, t.A.handle, "accounting.setup_status", {})).data.readiness.financial_year.source).toBe("default")
        const r: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "07-01", books_start_date: "2026-01-01" })
        expect(r.data).toMatchObject({ changed: true, fiscal_year_start: "07-01", books_start_date: "2026-01-01", applied_to_ledger: false })
        const s: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        expect(s.data.readiness).toMatchObject({ financial_year: { start: "07-01", source: "business" }, books_start: { requested: "2026-01-01", source: "requested" }, writes_enabled: true })
        expect(s.data.readiness.blocking_reasons.map((b: any) => b.code)).not.toEqual(expect.arrayContaining(["books_start_not_set"]))
        const bad: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "02-29" })
        expect(bad.error).toMatchObject({ code: "invalid_input", details: { reason: "invalid_financial_year_start" } })
      })

      it("cannot move after outbox rows exist; repeating the stored value is accepted", async () => {
        on()
        await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "07-01" })
        await ensureErpBusiness(c(), t.A.id)
        // A waiting ledger row (requested, not started, no outbox row) can still move. An earlier books start is not applied to the row.
        const moved: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "04-01", books_start_date: "2026-11-01" })
        expect(moved.data).toMatchObject({ changed: true, applied_to_ledger: false })
        await setErpProvisioningState(c(), t.A.id, "ready")
        // Once the ledger is no longer waiting it is locked even without outbox rows.
        const ready: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "05-01" })
        expect(ready.error).toMatchObject({ details: { reason: "accounting_setup_locked", lock_reason: "ledger_provisioning_started" } })
        const enq = await enqueueErpEvent(c(), { tenantId: t.A.id, type: "department.upserted", eventId: "dep_setup_lock:v1", sourceId: "dep_setup_lock", event: { type: "department.upserted", event_id: "dep_setup_lock:v1", code: "D1", name_en: "Dept" }, actor: actorFrom("user:usr_x"), dependsOn: [], meta: {} } as any, process.env)
        expect(enq).toBeTruthy()
        const locked: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "01-01" })
        expect(locked.error).toMatchObject({ code: "conflict", details: { reason: "accounting_setup_locked" } })
        const same: any = await run(t.A, t.A.handle, "accounting.setup_configure", { fiscal_year_start: "04-01" })
        expect(same.data).toMatchObject({ changed: false })
        expect((await run(t.A, t.A.handle, "accounting.setup_status", {})).data.readiness.settings_lock).toMatchObject({ locked: true })
      })

      it("captures a balanced set once, holds kinds without an ERP event, conflicts on another amount, isolates tenants", async () => {
        on()
        await books(t.A)
        await books(t.B)
        const noDate: any = await run(t.REAL, t.REAL.handle, "accounting.opening_balances.capture", set(LINES))
        expect(noDate.error).toBeTruthy()
        const wrong: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES, "2026-01-02"))
        expect(wrong.error).toMatchObject({ details: { reason: "as_of_not_books_start", expected_as_of: "2026-01-01" } })
        const unbalanced: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set([LINES[0]]))
        expect(unbalanced.error).toMatchObject({ code: "unprocessable", details: { reason: "opening_balances_unbalanced", difference: "1000.000", suggested_equity: { side: "credit", amount: "1000.000" } } })
        const float: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set([{ ...LINES[0], amount: "1000.5" }]))
        expect(float.error).toMatchObject({ details: { reason: "invalid_amount" } })
        const first: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES))
        expect(first.data).toMatchObject({ created: 3, existing: 0, held: 2, balance: { balanced: true } })
        expect(first.data.lines.map((l: any) => l.held_reason)).toEqual([null, "erp_requires_supplier_reference", "erp_event_not_available"])
        const again: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES))
        expect(again.data).toMatchObject({ created: 0, existing: 3 })
        const changed: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set([{ ...LINES[0], amount: "1000.500" }, LINES[1], { ...LINES[2], amount: "750.000" }]))
        expect(changed.error).toMatchObject({ code: "conflict", details: { reason: "opening_balance_conflict" } })
        expect(await erp().listErpOpeningBalances({ tenant_id: t.A.id }, { take: 10 })).toHaveLength(3)
        // The same set in another business is its own set (ids include the tenant), and A's lines are not visible to B.
        const other: any = await run(t.B, t.B.handle, "accounting.opening_balances.capture", set(LINES))
        expect(other.data).toMatchObject({ created: 3 })
        const listA: any = await run(t.A, t.A.handle, "accounting.opening_balances.list", {})
        expect(listA.data.summary).toMatchObject({ total: 3, held: 2, captured: 1, balanced: true, debits: "1000.000", credits: "1000.000" })
        const ids = (await erp().listErpOpeningBalances({}, { take: 20 })).map((r: any) => r.line_id)
        expect(new Set(ids).size).toBe(6)
        const s: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        expect(s.data.readiness.opening_balances).toMatchObject({ state: "captured", total: 3, held: 2, balanced: true })
        const viewer: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES), { role: "viewer" })
        expect(viewer.error?.code).toBe("forbidden")
        // One set per business: another date or an extra line is refused and writes nothing.
        const second: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set(LINES, "2025-12-31"))
        expect(second.error).toMatchObject({ code: "conflict", details: { reason: "opening_set_already_captured" } })
        const extra: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", set([...LINES, { kind: "cash", reference: "till", amount: "5.000" }, { kind: "customer_advance", reference: "adv", amount: "5.000" }]))
        expect(extra.error).toMatchObject({ details: { reason: "opening_set_already_captured" } })
        expect(await erp().listErpOpeningBalances({ tenant_id: t.A.id }, { take: 10 })).toHaveLength(3)
        // Held lines and an unconfirmed ERP migration keep readiness incomplete; the readiness key is always present.
        const ready: any = await run(t.A, t.A.handle, "accounting.setup_status", {})
        expect(ready.data.readiness).toMatchObject({ complete: false, erp_migration: { state: "not_ready" }, opening_balances: { expected_as_of: "2026-01-01", lock: { locked: false } } })
        expect(ready.data.readiness.blocking_reasons.map((b: any) => b.code)).toEqual(expect.arrayContaining(["opening_balances_not_in_ledger", "erp_migration_not_ready"]))
        // The pipeline audits the write (and the refusals) for this business.
        const audits = await (c().resolve("foulad_agent_governance") as any).listAuditLogs({ tenant_id: t.A.id, capability: "accounting.opening_balances.capture" }, { take: 50 })
        expect(audits.filter((a: any) => a.status === "success")).toHaveLength(2)
        expect(audits.filter((a: any) => a.status === "failed").length).toBeGreaterThanOrEqual(6)
        expect(audits.some((a: any) => a.status === "denied")).toBe(true)
        expect(JSON.stringify(audits.map((a: any) => a.input_redacted))).not.toContain("undefined")
      })

      it("a receivable with an order reference is held until the order is a pre-ledger order of the business (never sends a foreign order)", async () => {
        on()
        await books(t.A)
        const lines = [{ kind: "receivable", reference: "inv 1", amount: "10.000", order_id: "order_01FOREIGN0001" }, { kind: "opening_equity", reference: "eq", amount: "10.000", side: "credit" }]
        const r: any = await run(t.A, t.A.handle, "accounting.opening_balances.capture", { ...set(lines), send_receivables: true })
        expect(r.data.lines[0]).toMatchObject({ status: "captured", held_reason: null })
        expect(r.data.sent_receivables).toMatchObject({ sent: 0, blocked: "books_not_started" })
        await ensureErpBusiness(c(), t.A.id)
        await setErpProvisioningState(c(), t.A.id, "ready")
        const s = await sendOpeningReceivables(c(), t.A.id, actorFrom("user:usr_x"))
        expect(s).toMatchObject({ sent: 0, skipped: 1, blocked: null, results: [{ status: "skipped", reason: "order_not_pre_ledger" }] })
        expect(await erp().listErpOutboxEvents({ type: "opening.receivable" }, { take: 5 })).toHaveLength(0)
      })

      it("the migration workflow: dry run, digest confirm, idempotent rerun, activation gate for real merchants", async () => {
        on()
        const actor: any = { type: "system", id: "it" }
        const plan = { fiscal_year_start: "07-01", books_start_date: "2026-01-02", opening: set(LINES) }
        await expect(runAccountingSetupMigration(c(), { tenantId: t.REAL.id, plan, actor })).rejects.toMatchObject({ details: { reason: "activation_gate_closed" } })
        const dry = await runAccountingSetupMigration(c(), { tenantId: t.A.id, plan, actor })
        expect(dry).toMatchObject({ dry_run: true, counts: { settings_changed: 1, lines_created: 3, lines_held: 2 } })
        expect(await erp().listErpOpeningBalances({ tenant_id: t.A.id }, { take: 5 })).toHaveLength(0)
        const applied = await runAccountingSetupMigration(c(), { tenantId: t.A.id, plan, confirm: dry.plan_digest, actor })
        expect(applied.counts).toMatchObject({ lines_created: 3 })
        const rerun = await runAccountingSetupMigration(c(), { tenantId: t.A.id, plan, confirm: dry.plan_digest, actor })
        expect(rerun.counts).toMatchObject({ lines_created: 0, lines_existing: 3, settings_changed: 0 })
        expect(await erp().listErpOpeningBalances({ tenant_id: t.A.id }, { take: 10 })).toHaveLength(3)
        process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION = "1"
        expect((await runAccountingSetupMigration(c(), { tenantId: t.REAL.id, plan, actor })).dry_run).toBe(true)
      })
    })
  },
})
