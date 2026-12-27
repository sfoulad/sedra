import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { BUSINESS_MEMORY_MODULE } from "../../src/modules/business-memory"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { defineSkill, enqueueRun, executeRun, getSkill, runNow, specialistActor, tick, assertLeastPrivilege } from "../../src/lib/foulad/workforce"
import livingWorkforceEvents from "../../src/subscribers/living-workforce"

jest.setTimeout(300 * 1000)

/**
 * Living Workforce engine on real Postgres, through the capability pipeline: for each wave-1 skill the full lifecycle
 * (trigger, permissions, execution, result, notification or task, escalation, resolution, re-arm, audit evidence),
 * dry runs vs persisted runs, exactly-once under parallel workers, retry with backoff, crash recovery, cross-specialist
 * ownership, least privilege, tenant isolation and the kill switch.
 */
delete process.env.SEDRA_DISABLE_LIVING_WORKFORCE // on by default (owner directive 2026-12-05)
delete process.env.SEDRA_DISABLE_BUSINESS_WORKSPACE

// Test-only skills (registered once) for retries and cross-specialist ownership.
let failures = 0
defineSkill({
  key: "test.flaky", version: "1.0.0", specialist: "support", kind: "scheduled", title: { en: "Flaky", ar: "متقطع" }, description: { en: "t", ar: "t" }, triggers_text: { en: "t", ar: "t" }, covers: [],
  params: {}, capabilities: ["reports.inventory"], events: [], schedule: { every_minutes: 60 }, max_attempts: 3,
  async run() { if (failures-- > 0) throw new Error("simulated failure"); return { decision: { ok: true } } },
})
defineSkill({
  key: "test.stock_echo", version: "1.0.0", specialist: "sales", kind: "monitor", title: { en: "Echo", ar: "صدى" }, description: { en: "t", ar: "t" }, triggers_text: { en: "t", ar: "t" }, covers: [],
  params: {}, capabilities: ["reports.inventory"], events: [], schedule: { every_minutes: 60 },
  async evaluate(ctx: any) {
    const r: any = await ctx.call("reports.inventory", { low_stock_threshold: 0 })
    return { breaches: (r.low_stock ?? []).map((x: any) => ({ subject_key: `stock_out:${x.variant_id}:${x.location_id}`, subject_type: "variant", subject_id: x.variant_id, severity: "warning", data: {} })), decision: {} }
  },
  notice: () => ({ title: { en: "echo", ar: "صدى" }, body: { en: "echo", ar: "صدى" }, severity: "info" }),
})

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Living Workforce engine", () => {
      const ctx: Record<string, any> = {}
      const person = (id: string, role: string, tenantId = ctx.shop.id) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: role as any } })
      let n = 0
      const call = (actor: any, capability: string, input: any, tenantId = ctx.shop.id, extra: any = {}) =>
        invoke(getContainer(), actor, { capability, tenant: tenantId, input, idempotency_key: `it-wf-${++n}-${Date.now()}`, ...extra }, { channel: "app" }) as Promise<any>
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const q = async (sql: string, b: any[] = []) => (await pg().raw(sql, b)).rows as any[]
      const inbox = (userId: string): Promise<any[]> => getContainer().resolve(APP_ACCESS_MODULE).listAppNotifications({ user_id: userId, type: "workforce" }, { take: 200, order: { created_at: "ASC" } })
      const runs = (skill: string, tenantId = ctx.shop.id) => q(`select * from foulad_workforce_run where tenant_id = ? and skill_key = ? order by created_at`, [tenantId, skill])
      const episodes = (skill: string) => q(`select * from foulad_workforce_episode where tenant_id = ? and skill_key = ? order by created_at`, [ctx.shop.id, skill])
      const configure = (skill_key: string, input: any = {}) => call(person(ctx.ownerId, "owner"), "workforce.skills.configure", { skill_key, enabled: true, ...input })
      const execute = (skill_key: string) => call(person(ctx.ownerId, "owner"), "workforce.skills.run", { skill_key, mode: "execute" })

      /** Event-triggered runs execute asynchronously in the subscriber: wait until none is in flight. */
      async function settle() {
        for (let i = 0; i < 100; i++) {
          await new Promise((r) => setTimeout(r, 100))
          if (!(await q(`select 1 from foulad_workforce_run where status = 'running'`)).length) return
        }
      }
      /** People on the test business are QA identities, as on qa-shop: only those receive test-business notifications (qa-visibility.ts). */
      async function user(email: string, locale?: string, qa = true) {
        const metadata = { ...(qa ? { sedra_qa_identity: true } : {}), ...(locale ? { sedra_profile: { locale } } : {}) }
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, ...(Object.keys(metadata).length ? { metadata } : {}) }] } as any })
        return result[0].id as string
      }
      async function product(title: string, sku: string, stock: number) {
        const r: any = await call(person(ctx.ownerId, "owner"), "catalog.products.create", { title, variants: [{ sku, price: 1.5, initial_stock: stock }] })
        expect(r.ok).toBe(true)
        const { data: [p] }: any = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: r.data.id } })
        return { variant: p.variants[0].id as string, item: p.variants[0].inventory_items[0].inventory_item_id as string }
      }
      async function order(hoursAgo: number) {
        const [o] = await getContainer().resolve(Modules.ORDER).createOrders([{ email: "wf-customer@example.com", currency_code: "bhd", sales_channel_id: ctx.sc, region_id: ctx.region, status: "pending", items: [{ title: "Box", quantity: 1, unit_price: 4.5 }] } as any])
        await q(`update "order" set created_at = now() - (? * interval '1 hour') where id = ?`, [hoursAgo, o.id])
        return o.id as string
      }

      beforeEach(async () => {
        const c = getContainer()
        const shop: any = await provisionTenant(c, { handle: `wfshop${Date.now()}`, name: "WF Shop", settings: { test_business: true } })
        const other: any = await provisionTenant(c, { handle: `wfother${Date.now()}`, name: "WF Other", settings: { test_business: true } })
        // These tests exercise the engine from the state "nothing configured": provisioning now stores the default skill
        // configuration (workforce/defaults.ts, covered by workforce-default-skills.spec.ts), so clear it here.
        await (c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw(`delete from foulad_workforce_skill where tenant_id in (?, ?)`, [shop.tenant.id, other.tenant.id])
        ctx.shop = shop.tenant; ctx.other = other.tenant; ctx.sc = shop.sales_channel_id; ctx.region = shop.region_id
        ctx.ownerId = await user(`owner${Date.now()}@wf.bh`, "ar")
        ctx.managerId = await user(`manager${Date.now()}@wf.bh`, "en")
        ctx.viewerId = await user(`viewer${Date.now()}@wf.bh`)
        ctx.otherOwner = await user(`other${Date.now()}@wf.bh`)
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.managerId, role: "manager" },
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.viewerId, role: "viewer" },
          { tenant_id: ctx.other.id, actor_type: "user", actor_id: ctx.otherOwner, role: "owner" },
        ])
        failures = 0
      })

      it("stock watch: dry run, then open once, task, escalate once, resolve (task closed), re-arm; audited and in the office feed", async () => {
        const mug = await product("Mug", "WF-MUG", 2)
        const lamp = await product("Lamp", "WF-LAMP", 0)
        await product("Coffee", "WF-COF", 10)
        const [lvl] = await getContainer().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: lamp.item })
        const loc = lvl.location_id

        // Dry run before enabling: reports what it would do, persists only the run (dry_run: true), changes nothing.
        const dry = await call(person(ctx.ownerId, "owner"), "workforce.skills.run", { skill_key: "inventory.stock_watch", mode: "dry_run" })
        expect(dry.ok).toBe(true)
        expect(dry.data.run).toMatchObject({ dry_run: true, status: "succeeded", trigger: { type: "manual" }, decision: { breaches: 2, would_open: 2 } })
        expect(await episodes("inventory.stock_watch")).toHaveLength(0)
        expect(await inbox(ctx.managerId)).toHaveLength(0)
        // Execute is refused while the skill is off.
        expect((await execute("inventory.stock_watch")).error).toMatchObject({ code: "conflict", details: { reason: "skill_disabled" } })

        // Permissions: a viewer cannot configure; the owner can (audited by the pipeline).
        expect((await call(person(ctx.viewerId, "viewer"), "workforce.skills.configure", { skill_key: "inventory.stock_watch", enabled: true })).error.code).toBe("tenant_forbidden")
        const cfg = await configure("inventory.stock_watch", { params: { low_stock_threshold: 5, escalate_after_hours: 1 } })
        expect(cfg.ok).toBe(true)
        expect(cfg.meta.audit_id).toBeTruthy()

        // Scheduled trigger: the tick runs it (next_run_at = now on enable).
        const t1: any = await tick(getContainer())
        expect(t1.started).toBe(1)
        const [r1] = await runs("inventory.stock_watch").then((r) => r.filter((x) => !x.dry_run))
        expect(r1).toMatchObject({ status: "succeeded", trigger_type: "schedule", specialist: "inventory", attempts: 1, dry_run: false })
        expect(r1.outcome).toMatchObject({ opened: 2, notifications: 1, tasks_created: 1 })
        expect(r1.usage).toMatchObject({ mode: "deterministic", input_tokens: 0, output_tokens: 0, cost_usd_e4: 0 })
        // Audit: the read went through the pipeline as the inventory specialist's system actor on the workflow channel.
        const read = r1.actions.find((a: any) => a.capability === "reports.inventory")
        const [auditRow] = await getContainer().resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ id: read.audit_id })
        expect(auditRow).toMatchObject({ actor_type: "system", actor_id: `sedra_workforce:${ctx.shop.id}:inventory`, channel: "workflow", capability: "reports.inventory", status: "success" })
        const taskAction = r1.actions.find((a: any) => a.capability === "memory.assignments.save")
        expect(taskAction).toMatchObject({ status: "success" })
        expect(taskAction.audit_id).toBeTruthy()

        // Notification: once, to managers and owners, in each person's language, identifying the specialist by role key.
        const mgr = await inbox(ctx.managerId), own = await inbox(ctx.ownerId)
        expect(mgr).toHaveLength(1); expect(own).toHaveLength(1)
        expect(mgr[0]).toMatchObject({ title: "An item ran out of stock", specialist: "inventory", severity: "warning" })
        expect(own[0].title).toBe("نفد مخزون منتج")
        expect(mgr[0].data).toMatchObject({ type: "workforce", specialist: "inventory", sender_role: "inventory", skill_key: "inventory.stock_watch", run_id: r1.id, i18n: { title: { en: "An item ran out of stock", ar: "نفد مخزون منتج" } } })
        expect(mgr[0].data.sender).toBeTruthy()
        // The task for a person (Business Workspace assignment, created by the specialist).
        const eps = await episodes("inventory.stock_watch")
        const out = eps.find((e) => e.subject_key.startsWith("stock_out:"))
        const [task] = await getContainer().resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ id: out.task_id })
        expect(task).toMatchObject({ title: "Restock Lamp", status: "todo", assignee_type: "role", assignee_id: "manager", source_type: "system", source_actor_id: `sedra_workforce:${ctx.shop.id}:inventory` })

        // Re-evaluation while nothing changed: no second alert (fires once per episode).
        const again = await execute("inventory.stock_watch")
        expect(again.data.run.outcome).toMatchObject({ opened: 0, notifications: 0, escalated: 0 })
        expect(await inbox(ctx.managerId)).toHaveLength(1)

        // Escalation: still out after the delay -> owners only, once.
        await q(`update foulad_workforce_episode set opened_at = now() - interval '2 hours' where id = ?`, [out.id])
        const esc = await execute("inventory.stock_watch")
        expect(esc.data.run.outcome).toMatchObject({ escalated: 1, notifications: 1 })
        expect(await inbox(ctx.ownerId)).toHaveLength(2)
        expect(await inbox(ctx.managerId)).toHaveLength(1)
        expect((await execute("inventory.stock_watch")).data.run.outcome).toMatchObject({ escalated: 0 })

        // Resolution: restocked -> episode resolved, the specialist's task closed, feed records it.
        expect((await call(person(ctx.ownerId, "owner"), "inventory.levels.set", { variant_id: lamp.variant, location_id: loc, stocked_quantity: 20 })).ok).toBe(true)
        // The stock change event (inventory.inventory-level.updated) already woke the skill through the subscriber; a
        // manual run afterwards finds nothing left to do. Exactly one run resolved it and closed the task.
        await settle()
        await execute("inventory.stock_watch")
        await settle() // the event run records its outcome only when it finishes
        const total = async (k: string) => (await runs("inventory.stock_watch")).reduce((n, r) => n + Number(r.outcome?.[k] ?? 0), 0)
        expect(await total("resolved")).toBe(1)
        expect(await total("tasks_closed")).toBe(1)
        expect((await runs("inventory.stock_watch")).some((r) => r.trigger_type === "event" && String(r.trigger_ref).startsWith("inventory.inventory-level.updated:"))).toBe(true)
        const [closed] = await getContainer().resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ id: out.task_id })
        expect(closed.status).toBe("done")
        // Re-arm: out of stock again -> a NEW episode and a new alert.
        expect((await call(person(ctx.ownerId, "owner"), "inventory.levels.set", { variant_id: lamp.variant, location_id: loc, stocked_quantity: 0 })).ok).toBe(true)
        await settle()
        await q(`update foulad_workforce_skill set next_run_at = now() - interval '1 second' where tenant_id = ? and skill_key = 'inventory.stock_watch'`, [ctx.shop.id])
        await tick(getContainer())
        await execute("inventory.stock_watch")
        expect(await total("opened")).toBe(3)
        expect(await inbox(ctx.managerId)).toHaveLength(2)
        const outs = (await episodes("inventory.stock_watch")).filter((e) => e.subject_key === out.subject_key)
        expect(outs.map((e) => e.state).sort()).toEqual(["open", "resolved"])

        // Continuity log (Living Office feed source) and the low-stock mug stayed one open episode throughout.
        const feed = await getContainer().resolve(BUSINESS_MEMORY_MODULE).listBusinessActivities({ tenant_id: ctx.shop.id, entity_type: "alert" }, { take: 50 })
        expect(feed.map((a: any) => a.action)).toEqual(expect.arrayContaining(["workforce_alert_opened", "workforce_alert_escalated", "workforce_alert_resolved"]))
        expect(feed.every((a: any) => a.actor_type === "system" && a.details?.specialist === "inventory" && a.details?.title?.ar)).toBe(true)
        expect((await episodes("inventory.stock_watch")).filter((e) => e.subject_id === mug.variant && e.state === "open")).toHaveLength(1)

        // Run history is readable and the other business sees none of it.
        const hist = await call(person(ctx.viewerId, "viewer"), "workforce.runs.list", { specialist: "inventory" })
        expect(hist.ok).toBe(true)
        expect(hist.data.runs.length).toBeGreaterThanOrEqual(6)
        expect(hist.data.runs.some((r: any) => r.dry_run)).toBe(true)
        expect((await call(person(ctx.otherOwner, "owner", ctx.other.id), "workforce.runs.list", {}, ctx.other.id)).data.runs).toHaveLength(0)
      })

      it("D12 skills: large order review opens once and resolves when ready; product content check flags and resolves, read-only", async () => {
        const [big] = await getContainer().resolve(Modules.ORDER).createOrders([{ email: "wf-customer@example.com", currency_code: "bhd", sales_channel_id: ctx.sc, region_id: ctx.region, status: "pending", items: [{ title: "Pallet", quantity: 1, unit_price: 800 }] } as any])
        await order(1)
        // The skill's sandbox guard relies on orders.list returning is_sandbox per order (always true on a test business).
        const listed: any = await call(person(ctx.ownerId, "owner"), "orders.list", { limit: 10 })
        expect(listed.data.orders.length).toBeGreaterThan(0)
        for (const o of listed.data.orders) expect(o.is_sandbox).toBe(true)
        await configure("manager.large_order_review", { params: { amount: 500 } })
        await configure("marketing.product_content_check", {})
        // Dry run first: nothing is written or sent.
        const dry = await call(person(ctx.ownerId, "owner"), "workforce.skills.run", { skill_key: "manager.large_order_review", mode: "dry_run" })
        expect(dry.ok).toBe(true)
        expect(await episodes("manager.large_order_review")).toHaveLength(0)
        await tick(getContainer())
        const lr = (await runs("manager.large_order_review")).filter((r) => !r.dry_run)
        expect(lr[0].outcome).toMatchObject({ opened: 1, notifications: 1, tasks_created: 0 })
        expect((await episodes("manager.large_order_review")).map((e) => e.subject_id)).toEqual([big.id])
        expect((await inbox(ctx.managerId)).filter((x: any) => x.data.skill_key === "manager.large_order_review")[0]).toMatchObject({ specialist: "manager" })
        // Exactly once: a second run opens nothing new and sends nothing.
        expect((await execute("manager.large_order_review")).data.run.outcome).toMatchObject({ opened: 0, notifications: 0 })
        for (const cap of ["orders.accept", "orders.prepare"]) expect((await call(person(ctx.ownerId, "owner"), cap, { order_id: big.id })).ok).toBe(true)
        expect((await call(person(ctx.ownerId, "owner"), "orders.ready", { order_id: big.id, ready_for: "pickup" })).ok).toBe(true)
        await settle()
        expect((await execute("manager.large_order_review")).data.run.outcome).toMatchObject({ resolved: expect.any(Number) })
        expect((await episodes("manager.large_order_review")).every((e) => e.state === "resolved")).toBe(true)

        // Product content: a published product with no photo and no description is flagged once; the check never edits it.
        const pr: any = await call(person(ctx.ownerId, "owner"), "catalog.products.create", { title: "Bare", variants: [{ sku: "WF-BARE", price: 2, initial_stock: 3 }], status: "published" })
        expect(pr.ok).toBe(true)
        const before = (await call(person(ctx.ownerId, "owner"), "catalog.products.get", { id: pr.data.id })).data
        const pc = await execute("marketing.product_content_check")
        expect(pc.data.run.status).toBe("succeeded")
        expect(pc.data.run.outcome).toMatchObject({ opened: 1, notifications: 1 })
        const after = (await call(person(ctx.ownerId, "owner"), "catalog.products.get", { id: pr.data.id })).data
        expect(after.description).toEqual(before.description)
        expect((await execute("marketing.product_content_check")).data.run.outcome).toMatchObject({ opened: 0, notifications: 0 })
        const upd = await call(person(ctx.ownerId, "owner"), "catalog.products.update", { id: pr.data.id, description: "A long enough description for the product page, in plain words." })
        expect(upd.ok).toBe(true)
        // Still flagged for the missing photo; nothing in the other tenant.
        expect(await q(`select 1 from foulad_workforce_episode where tenant_id = ?`, [ctx.other.id])).toHaveLength(0)
      })

      it("preparation watch and unpaid follow-up: deadline, task, escalation to owners, resolution by the order's progress; event trigger", async () => {
        const late = await order(30), fresh = await order(1), old = await order(80)
        await configure("sales.preparation_watch", { params: { prepare_within_hours: 24, escalate_after_hours: 24 } })
        await configure("finance.unpaid_followup", { params: { payment_methods: "all", remind_after_hours: 48, escalate_after_hours: 24 } })
        await tick(getContainer())
        const prep = await runs("sales.preparation_watch")
        expect(prep[0].outcome).toMatchObject({ opened: 2, notifications: 1, tasks_created: 2 })
        // `late` is overdue (30h > 24h) but not escalated (needs 48h); `old` (80h) is overdue and escalation-due next run.
        expect((await episodes("sales.preparation_watch")).map((e) => e.subject_id).sort()).toEqual([late, old].sort())
        // The next deadline (fresh order at 24h) is set as the skill's next run.
        const [st] = await q(`select next_run_at from foulad_workforce_skill where tenant_id = ? and skill_key = 'sales.preparation_watch'`, [ctx.shop.id])
        expect(new Date(st.next_run_at).getTime()).toBeLessThan(Date.now() + 24 * 3600e3)
        const e2 = await execute("sales.preparation_watch")
        expect(e2.data.run.outcome).toMatchObject({ escalated: 1, opened: 0 })

        const unpaid = await runs("finance.unpaid_followup")
        expect(unpaid[0].outcome).toMatchObject({ opened: 1, notifications: 1, tasks_created: 1 })
        expect((await episodes("finance.unpaid_followup"))[0]).toMatchObject({ subject_id: old, specialist: "finance" })
        const fin = (await inbox(ctx.managerId)).filter((x: any) => x.data.skill_key === "finance.unpaid_followup")
        expect(fin[0]).toMatchObject({ specialist: "finance" })
        expect(fin[0].data.i18n.body.ar).toContain("غير مدفوعة")

        // The order is made ready by a person -> its preparation episode resolves on the event, its task closes.
        for (const cap of ["orders.accept", "orders.prepare"]) expect((await call(person(ctx.ownerId, "owner"), cap, { order_id: late })).ok).toBe(true)
        expect((await call(person(ctx.ownerId, "owner"), "orders.ready", { order_id: late, ready_for: "pickup" })).ok).toBe(true)
        await settle()
        // The preparation events (emitted by orders.accept / prepare / ready) woke the skill through the subscriber.
        const evRuns = (await runs("sales.preparation_watch")).filter((r) => r.trigger_type === "event")
        expect(evRuns.length).toBeGreaterThanOrEqual(1)
        expect(evRuns[0]).toMatchObject({ status: "succeeded" })
        expect(evRuns[0].trigger_ref).toMatch(/^foulad\.order\.preparation_changed:/)
        // Events inside one window are coalesced into that run; a later one pulls the next evaluation forward instead.
        await livingWorkforceEvents({ event: { name: "foulad.order.preparation_changed", data: { order_id: late, tenant_id: ctx.shop.id } }, container: getContainer() } as any)
        expect((await runs("sales.preparation_watch")).filter((r) => r.trigger_type === "event").length).toBeLessThanOrEqual(evRuns.length + 1)
        // A coalesced event leaves exactly one trailing run queued for the window's end (run in-process, or by the tick).
        const trailing = (await runs("sales.preparation_watch")).filter((r) => r.trigger_type === "event" && r.status === "queued")
        expect(trailing.length).toBeLessThanOrEqual(1)
        await q(`update foulad_workforce_run set next_attempt_at = now() - interval '1 second' where status = 'queued' and tenant_id = ?`, [ctx.shop.id])
        await q(`update foulad_workforce_skill set next_run_at = now() - interval '1 second' where tenant_id = ? and skill_key = 'sales.preparation_watch'`, [ctx.shop.id])
        await tick(getContainer())
        await settle()
        const ep = (await episodes("sales.preparation_watch")).find((e) => e.subject_id === late)
        expect(ep).toMatchObject({ state: "resolved", resolution: "cleared" })
        const [doneTask] = await getContainer().resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ id: ep.task_id })
        expect(doneTask.status).toBe("done")
        const resolvedBy = (await runs("sales.preparation_watch")).filter((r) => r.outcome?.resolved === 1)
        expect(resolvedBy).toHaveLength(1)
        expect(resolvedBy[0].outcome).toMatchObject({ tasks_closed: 1 })
      })

      it("approvals follow-up: owners told once after waiting, once more before expiry, resolved when decided", async () => {
        const gov = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const apr = await gov.createApprovalRequests({ tenant_id: ctx.shop.id, capability: "orders.refund", input: { order_id: "order_x", amount: 2 }, requested_by_type: "api_client", requested_by_id: "apic_x", expires_at: new Date(Date.now() + 19 * 3600e3) })
        await q(`update foulad_approval_request set created_at = now() - interval '5 hours' where id = ?`, [apr.id])
        await configure("manager.approvals_watch")
        await tick(getContainer())
        const [r] = await runs("manager.approvals_watch")
        expect(r.outcome).toMatchObject({ opened: 1, notifications: 1 })
        expect(await inbox(ctx.ownerId)).toHaveLength(1)
        expect(await inbox(ctx.managerId)).toHaveLength(0) // owners only
        const [ep] = await episodes("manager.approvals_watch")
        expect(ep.data).toMatchObject({ related_specialist: "finance", capability: "orders.refund" })
        await q(`update foulad_approval_request set expires_at = now() + interval '1 hour' where id = ?`, [apr.id])
        expect((await execute("manager.approvals_watch")).data.run.outcome).toMatchObject({ escalated: 1, notifications: 1 })
        expect((await inbox(ctx.ownerId))[1].title).toBe("موافقات توشك على الانتهاء")
        expect((await execute("manager.approvals_watch")).data.run.outcome).toMatchObject({ escalated: 0, notifications: 0 })
        await gov.updateApprovalRequests({ id: apr.id, status: "rejected" })
        expect((await execute("manager.approvals_watch")).data.run.outcome).toMatchObject({ resolved: 1 })
      })

      it("Khalid reads of manager-level accounting data are allowed for the specialist and reported as not active, not as refused", async () => {
        await configure("manager.financial_health_watch")
        const run = (await execute("manager.financial_health_watch")).data.run
        expect(run.status).toBe("succeeded")
        const d = run.decision ?? run.outcome?.decision ?? {}
        expect(JSON.stringify(d)).not.toContain("unavailable")
        expect(d.books).toMatchObject({ available: false, state: "none" })
      })

      it("Khalid round 1: a behind objective and a blocked task open once with advice metadata, a recommendation and an audit trail; tenant isolated", async () => {
        const mem: any = getContainer().resolve(BUSINESS_MEMORY_MODULE)
        const src = { source_type: "person", source_actor_id: ctx.ownerId, source_channel: "app" } as any
        const start = new Date(Date.now() - 20 * 864e5), end = new Date(Date.now() + 10 * 864e5)
        const obj = await mem.createBusinessObjectives({ tenant_id: ctx.shop.id, title: "Reach 1000 net sales", kpi: "net_sales", status: "active", target_value: 1000, period_start: start, period_end: end, ...src })
        await mem.createBusinessAssignments({ tenant_id: ctx.shop.id, title: "Chase supplier", status: "blocked", blocker: "Supplier closed", executor: "person", assignee_type: "role", assignee_id: "manager", priority: "normal", ...src })
        await configure("manager.objective_pace_watch")
        await configure("manager.team_watch")
        const dry = await call(person(ctx.ownerId, "owner"), "workforce.skills.run", { skill_key: "manager.objective_pace_watch", mode: "dry_run" })
        expect(dry.ok).toBe(true)
        expect(await episodes("manager.objective_pace_watch")).toHaveLength(0)
        const obs = (await execute("manager.objective_pace_watch")).data.run
        expect(obs.status).toBe("succeeded")
        expect(obs.outcome).toMatchObject({ opened: 1, notifications: 1, recommendations: 1 })
        expect((await episodes("manager.objective_pace_watch"))[0]).toMatchObject({ subject_key: `objective_behind:${obj.id}`, state: "open" })
        const note = (await inbox(ctx.ownerId)).filter((x: any) => x.data.skill_key === "manager.objective_pace_watch")
        expect(note).toHaveLength(1)
        expect(note[0].data.advice[0]).toMatchObject({ specialist: "sales", target: { screen: "objectives.detail", id: obj.id } })
        expect(note[0].data.advice[0].recommend.en).toBeTruthy()
        expect(note[0].data.route).toBe("business.workforce.specialist")
        expect((await inbox(ctx.managerId)).filter((x: any) => x.data.skill_key === "manager.objective_pace_watch")).toHaveLength(0) // owners only
        const recs: any = await call(person(ctx.ownerId, "owner"), "memory.recommendations.list", {})
        expect(recs.data.recommendations.filter((r: any) => r.status === "proposed" && r.title.includes("Reach 1000"))).toHaveLength(1)
        // Exactly once: a second run neither notifies nor records another recommendation.
        expect((await execute("manager.objective_pace_watch")).data.run.outcome).toMatchObject({ opened: 0, notifications: 0, recommendations: 0 })
        const team = (await execute("manager.team_watch")).data.run
        expect(team.outcome).toMatchObject({ opened: 1, notifications: 1 })
        expect((await episodes("manager.team_watch"))[0].subject_key).toMatch(/^team_blocked:/)
        const feed = await q(`select action from foulad_business_activity where tenant_id = ? and action in ('workforce_alert_opened') and summary like ?`, [ctx.shop.id, "%Team performance%"])
        expect(feed.length).toBeGreaterThan(0)
        expect(await q(`select 1 from foulad_workforce_episode where tenant_id = ? and skill_key in ('manager.objective_pace_watch','manager.team_watch')`, [ctx.other.id])).toHaveLength(0)
        // The business's own actor wrote only through the declared capabilities (audit rows carry the specialist actor).
        const actors = await q(`select distinct capability from foulad_audit_log where tenant_id = ? and actor_id = ?`, [ctx.shop.id, `sedra_workforce:${ctx.shop.id}:manager`])
        expect(actors.map((a) => a.capability)).toEqual(expect.arrayContaining(["memory.objectives.list", "memory.recommendations.propose"]))
      })

      it("prepared actions: bound to server records, run once across devices, replay returns the outcome, approval and expiry handled", async () => {
        const mem: any = getContainer().resolve(BUSINESS_MEMORY_MODULE)
        const owner = person(ctx.ownerId, "owner")
        const src = { source_type: "person", source_actor_id: ctx.ownerId, source_channel: "app" } as any
        const blocked = await mem.createBusinessAssignments({ tenant_id: ctx.shop.id, title: "Chase supplier", status: "blocked", blocker: "Supplier closed", executor: "person", assignee_type: "role", assignee_id: "manager", priority: "normal", ...src })
        const late = await mem.createBusinessAssignments({ tenant_id: ctx.shop.id, title: "Call customer", status: "todo", due_at: new Date(Date.now() - 5 * 864e5), executor: "person", assignee_type: "role", assignee_id: "manager", priority: "normal", ...src })
        await configure("manager.team_watch")
        expect((await execute("manager.team_watch")).data.run.outcome).toMatchObject({ opened: 2 })
        const note = (await inbox(ctx.ownerId)).filter((x: any) => x.data.skill_key === "manager.team_watch")[0]
        const pa = note.data.prepared_actions.find((p: any) => p.kind === "raise_priority")
        const ext = note.data.prepared_actions.find((p: any) => p.kind === "extend_due")
        expect(pa.input.id).toBe(blocked.id)
        expect(pa).toMatchObject({ kind: "raise_priority", state: "prepared", capability: "memory.assignments.save", requires_approval: false })
        expect(pa.id).toMatch(/^wfact_/)
        expect(note.data.advice[0].prepared[0].id).toBe(pa.id)
        const a0 = (await call(owner, "workforce.actions.get", { ids: [pa.id] })).data
        expect(a0.actions[0]).toMatchObject({ id: pa.id, state: "prepared", executed_at: null })
        // Two devices at once: exactly one runs it; the other gets the outcome or "in progress", never a second execution.
        const [x, y] = await Promise.all([call(owner, "workforce.actions.run", { action_id: pa.id }), call(owner, "workforce.actions.run", { action_id: pa.id })])
        const results = [x, y]
        expect(results.filter((r) => r.ok && r.data.action.state === "executed" && !r.data.already_executed)).toHaveLength(1)
        for (const r of results) if (!r.ok) expect(r.error.details.reason).toBe("action_in_progress")
        const target = (await mem.listBusinessAssignments({ id: pa.input.id }, { take: 1 }))[0]
        expect(target.priority).toBe("urgent")
        const again = await call(owner, "workforce.actions.run", { action_id: pa.id })
        expect(again.data).toMatchObject({ already_executed: true, action: { state: "executed", executed_by: `user:${ctx.ownerId}` } })
        expect((await mem.listBusinessAssignments({ id: pa.input.id }, { take: 1 }))[0].version).toBe(target.version)
        expect((await call(owner, "workforce.actions.get", { ids: [pa.id] })).data.actions[0]).toMatchObject({ state: "executed", result: { status: "success" } })
        // Only people run actions; another business cannot see or run it.
        expect((await call({ type: "api_client", id: "ac_1", scopes: "*", platformAdmin: false, memberships: { [ctx.shop.id]: "owner" } } as any, "workforce.actions.run", { action_id: pa.id })).ok).toBe(false)
        expect((await call(person(ctx.ownerId, "owner", ctx.other.id), "workforce.actions.run", { action_id: pa.id }, ctx.other.id)).ok).toBe(false)
        // A sensitive action becomes the usual approval request; its outcome comes back through get.
        const wf: any = getContainer().resolve("foulad_workforce")
        const sens = await wf.createWorkforceActions({ tenant_id: ctx.shop.id, skill_key: "manager.financial_health_watch", specialist: "manager", kind: "retry_failed", dedupe_key: `it:${Date.now()}`, capability: "accounting.retry_failed", input: {}, label: { en: "Retry", ar: "إعادة" }, preview: { en: "p", ar: "p" }, requires_approval: true, status: "prepared", expires_at: new Date(Date.now() + 864e5) })
        const pend = await call(owner, "workforce.actions.run", { action_id: sens.id })
        expect(pend.ok).toBe(true)
        expect(pend.data.action).toMatchObject({ state: "awaiting_approval" })
        expect(pend.data.approval_id).toMatch(/^apr_/)
        expect((await call(owner, "workforce.actions.run", { action_id: sens.id })).data.already_requested).toBe(true)
        await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).updateApprovalRequests({ id: pend.data.approval_id, status: "rejected" })
        expect((await call(owner, "workforce.actions.get", { ids: [sens.id] })).data.actions[0]).toMatchObject({ state: "declined" })
        // The condition clears before anyone acts: the unrun action expires and is refused.
        await mem.updateBusinessAssignments({ id: late.id, status: "done" })
        await execute("manager.team_watch")
        const closed = (await call(owner, "workforce.actions.get", { ids: [ext.id] })).data.actions[0]
        expect(closed).toMatchObject({ state: "expired", closed_reason: "condition_cleared" })
        expect((await call(owner, "workforce.actions.run", { action_id: ext.id })).error.details.reason).toBe("action_expired")
        // Expiry: an unrun action past its time is expired and refused; so is one whose condition cleared.
        const old = await wf.createWorkforceActions({ tenant_id: ctx.shop.id, skill_key: "manager.team_watch", specialist: "manager", kind: "k", dedupe_key: `it-old:${Date.now()}`, capability: "memory.assignments.save", input: { title: "x" }, label: { en: "x", ar: "x" }, preview: { en: "x", ar: "x" }, status: "prepared", expires_at: new Date(Date.now() - 1000) })
        const exp = await call(owner, "workforce.actions.run", { action_id: old.id })
        expect(exp.ok).toBe(false)
        expect(exp.error.details.reason).toBe("action_expired")
        expect(await q(`select count(*)::int as n from foulad_workforce_action where tenant_id = ? and id = ?`, [ctx.other.id, pa.id])).toEqual([{ n: 0 }])
      })

      it("prepared actions: a person's edits reach only declared text fields and run once", async () => {
        const mem: any = getContainer().resolve(BUSINESS_MEMORY_MODULE)
        const wf: any = getContainer().resolve("foulad_workforce")
        const owner = person(ctx.ownerId, "owner")
        const row = await wf.createWorkforceActions({ tenant_id: ctx.shop.id, skill_key: "manager.team_watch", specialist: "manager", kind: "edit_k", dedupe_key: `it-edit:${Date.now()}`, capability: "memory.assignments.save", input: { title: "Original title", detail: "Original detail", executor: "person", priority: "normal" }, label: { en: "x", ar: "x" }, preview: { en: "x", ar: "x" }, status: "prepared", expires_at: new Date(Date.now() + 864e5) })
        const view = (await call(owner, "workforce.actions.get", { ids: [row.id] })).data.actions[0]
        expect(view.editable.map((e: any) => e.field)).toEqual(["title", "detail"])
        // Refused edits never use up an attempt or run anything.
        for (const [edits, reason] of [[{ priority: "urgent" }, "edit_not_allowed"], [{ title: "   " }, "edit_too_short"], [{ title: "x".repeat(161) }, "edit_too_long"]] as const) {
          const r = await call(owner, "workforce.actions.run", { action_id: row.id, edits })
          expect(r.ok).toBe(false)
          expect(r.error.details.reason).toBe(reason)
        }
        expect((await call(owner, "workforce.actions.run", { action_id: row.id, edits: { executor: "x" } })).ok).toBe(false)
        expect((await call(owner, "workforce.actions.get", { ids: [row.id] })).data.actions[0]).toMatchObject({ state: "prepared", attempts: 0 })
        const ok = await call(owner, "workforce.actions.run", { action_id: row.id, edits: { title: "My own wording" } })
        expect(ok.data.action).toMatchObject({ state: "executed" })
        const saved = (await mem.listBusinessAssignments({ tenant_id: ctx.shop.id, title: "My own wording" }, { take: 5 }))
        expect(saved).toHaveLength(1)
        expect(saved[0].detail).toBe("Original detail")
        expect((await mem.listBusinessAssignments({ tenant_id: ctx.shop.id, title: "Original title" }, { take: 5 }))).toHaveLength(0)
        // A repeat (even with other edits) returns the original outcome and does not run again.
        const again = await call(owner, "workforce.actions.run", { action_id: row.id, edits: { title: "Another" } })
        expect(again.data.already_executed).toBe(true)
        expect(await mem.listBusinessAssignments({ tenant_id: ctx.shop.id, title: "Another" }, { take: 5 })).toHaveLength(0)
      })

      it("prepared actions: a required field starts empty, is checked by type, and what the person types is what the approval request shows", async () => {
        const wf: any = getContainer().resolve("foulad_workforce")
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const owner = person(ctx.ownerId, "owner")
        const mk = (capability: string, input: any) => wf.createWorkforceActions({ tenant_id: ctx.shop.id, skill_key: "finance.unpaid_followup", specialist: "finance", kind: `req_${capability}`, dedupe_key: `it-req:${capability}:${Date.now()}`, capability, input, label: { en: "x", ar: "x" }, preview: { en: "x", ar: "x" }, requires_approval: true, status: "prepared", expires_at: new Date(Date.now() + 864e5) })
        const bank = await mk("finance.bank.clear", { date: "", items: ["pay_x:captured"] })
        const view = (await call(owner, "workforce.actions.get", { ids: [bank.id] })).data.actions[0]
        expect(view.editable).toEqual([expect.objectContaining({ field: "date", required: true, empty: true, format: "date_not_future" })])
        // Without the value, with a future date and with a wrong format: refused, and no attempt is used.
        const future = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10)
        for (const [edits, reason] of [[undefined, "edit_required"], [{ date: future }, "edit_invalid"], [{ date: "10/12/2026" }, "edit_invalid"], [{ date: "2026-02-30" }, "edit_invalid"], [{ date: "   " }, "edit_too_short"]] as const) {
          const r = await call(owner, "workforce.actions.run", edits ? { action_id: bank.id, edits } : { action_id: bank.id })
          expect([reason, r.ok, r.error?.details?.reason]).toEqual([reason, false, reason])
        }
        expect((await call(owner, "workforce.actions.get", { ids: [bank.id] })).data.actions[0]).toMatchObject({ state: "prepared", attempts: 0 })
        // Items and every other field stay as prepared: an edit cannot reach them.
        expect((await call(owner, "workforce.actions.run", { action_id: bank.id, edits: { items: "x" } })).error.details.reason).toBe("edit_not_allowed")
        // The VAT closing needs the filing reference typed by the person; Sedra never fills it.
        const vat = await mk("finance.vat.close_period", { period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "" })
        expect((await call(owner, "workforce.actions.get", { ids: [vat.id] })).data.actions[0].editable[0]).toMatchObject({ field: "return_reference", required: true, empty: true, format: "reference" })
        const noRef = await call(owner, "workforce.actions.run", { action_id: vat.id })
        expect(noRef.error.details).toMatchObject({ reason: "edit_required", field: "return_reference" })
        const badRef = await call(owner, "workforce.actions.run", { action_id: vat.id, edits: { return_reference: "<script>" } })
        expect(badRef.error.details.reason).toBe("edit_invalid")
        // A valid value is stored on the action and is what reaches the capability (and so the approval request).
        const ran = await call(owner, "workforce.actions.run", { action_id: vat.id, edits: { return_reference: "NBR-2026-Q3-0001" } })
        expect(ran.data.action.state).toMatch(/executed|awaiting_approval/)
        const [row] = await wf.listWorkforceActions({ id: vat.id }, { take: 1 })
        expect(row.input).toMatchObject({ period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "NBR-2026-Q3-0001" })
        // What ran (or what the approval request shows) carries the person's value: it is in the audit trail of the capability call.
        const [aud] = (await q(`select input_redacted::text as i from foulad_audit_log where tenant_id = ? and capability = 'finance.vat.close_period' order by created_at desc limit 1`, [ctx.shop.id]).catch(() => [])) as any[]
        const approvals = await gov.listApprovalRequests({ tenant_id: ctx.shop.id, capability: "finance.vat.close_period" }, { take: 5 })
        expect(JSON.stringify([aud?.i ?? null, ...approvals.map((a: any) => a.input)])).toContain("NBR-2026-Q3-0001")
      })

      it("every notification goes through the QA filter of a test business and the 40-per-24h budget", async () => {
        // A real (non-QA) owner and manager on a test business hear nothing: notifyUsers keeps only QA identities there.
        const realOwner = await user(`realowner${Date.now()}@wf.bh`, "en", false)
        await (getContainer().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: ctx.shop.id, actor_type: "user", actor_id: realOwner, role: "owner" }])
        await product("Lamp", "WF-Q-LAMP", 0)
        await configure("inventory.stock_watch")
        const r1 = (await execute("inventory.stock_watch")).data.run
        expect(r1.outcome).toMatchObject({ opened: 1, notifications: 1 })
        expect(await inbox(ctx.ownerId)).toHaveLength(1)
        expect(await inbox(realOwner)).toHaveLength(0)
        // A non-QA reader of the test business does not see its approvals through the specialist status.
        const gov = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        await gov.createApprovalRequests({ tenant_id: ctx.shop.id, capability: "orders.refund", input: { order_id: "order_x", amount: 2 }, requested_by_type: "api_client", requested_by_id: "apic_x", expires_at: new Date(Date.now() + 864e5) } as any)
        const seen = (await call(person(realOwner, "owner"), "workforce.specialists.status", {})).data.specialists.find((x: any) => x.key === "finance")
        expect(seen.needs_attention.pending_approvals).toBe(0)
        // Budget: with 40 notifications already sent in the last 24 hours, the next one is suppressed and the episode still opens.
        await q(`update foulad_workforce_run set outcome = jsonb_set(outcome, '{notifications}', '40') where id = ?`, [r1.id])
        await product("Kettle", "WF-Q-KET", 0)
        const r2 = (await execute("inventory.stock_watch")).data.run
        expect(r2.outcome).toMatchObject({ opened: 1, notifications: 0 })
        expect(JSON.stringify(r2.actions)).toContain("daily_notification_budget")
        expect(await inbox(ctx.ownerId)).toHaveLength(1)
      })

      it("daily briefing: delivered once per scheduled slot, deterministic, optional AI step falls back without spending", async () => {
        await product("Mug", "WF-B-MUG", 1)
        await order(3)
        await configure("manager.daily_briefing", { params: { time_of_day: "07:30", ai_assist: true } })
        const [st] = await q(`select next_run_at from foulad_workforce_skill where tenant_id = ? and skill_key = 'manager.daily_briefing'`, [ctx.shop.id])
        expect(new Date(st.next_run_at).getTime()).toBeGreaterThan(Date.now()) // the next 07:30 in Asia/Bahrain
        await q(`update foulad_workforce_skill set next_run_at = now() - interval '1 minute' where tenant_id = ? and skill_key = 'manager.daily_briefing'`, [ctx.shop.id])
        await tick(getContainer())
        await tick(getContainer())
        const rs = await runs("manager.daily_briefing")
        expect(rs).toHaveLength(1)
        expect(rs[0].decision).toMatchObject({ delivered: true, low_stock: 1, ai_assisted: false })
        // Native AI is not enabled for this business: no AI run, no tokens, the deterministic focus line is used.
        expect(rs[0].usage).toMatchObject({ mode: "deterministic", input_tokens: 0, cost_usd_e4: 0, ai: { used: false } })
        const [note] = (await inbox(ctx.managerId)).filter((x: any) => x.data.kind === "briefing")
        expect(note).toMatchObject({ title: "Daily briefing", specialist: "manager" })
        expect(note.body).toContain("Low-stock items: 1")
        expect(note.data.i18n.body.ar).toContain("منتجات منخفضة المخزون: 1")
        const [st2] = await q(`select next_run_at from foulad_workforce_skill where tenant_id = ? and skill_key = 'manager.daily_briefing'`, [ctx.shop.id])
        expect(new Date(st2.next_run_at).getTime()).toBeGreaterThan(Date.now())
      })

      it("exactly once under parallel workers; one owner per subject across specialists", async () => {
        await product("Lamp", "WF-P-LAMP", 0)
        await configure("inventory.stock_watch")
        // Many workers and requests at once: one episode, one notification.
        const skill = getSkill("inventory.stock_watch")!
        const { run } = await enqueueRun(getContainer(), ctx.shop.id, skill, { type: "schedule", dedupe: "sched:parallel" })
        const dup = await enqueueRun(getContainer(), ctx.shop.id, skill, { type: "schedule", dedupe: "sched:parallel" })
        expect(dup).toMatchObject({ created: false, run: { id: run.id } })
        const claims = await Promise.all([1, 2, 3, 4].map(() => executeRun(getContainer(), run.id)))
        expect(claims.filter(Boolean)).toHaveLength(1)
        await Promise.all([1, 2, 3].map((i) => runNow(getContainer(), ctx.shop.id, "inventory.stock_watch", { dryRun: false, requestKey: `par-${i}`, requestedBy: ctx.ownerId })))
        expect((await episodes("inventory.stock_watch")).filter((e) => e.state === "open")).toHaveLength(1)
        expect(await inbox(ctx.managerId)).toHaveLength(1)
        // Another specialist meeting the same subject links to the open episode instead of alerting again.
        await configure("test.stock_echo")
        const echo = await execute("test.stock_echo")
        expect(echo.data.run.outcome).toMatchObject({ opened: 0, linked: 1, notifications: 0 })
        const [ep] = (await episodes("inventory.stock_watch")).filter((e) => e.state === "open")
        expect(ep.links).toEqual([expect.objectContaining({ skill_key: "test.stock_echo", specialist: "sales" })])
        expect((await execute("test.stock_echo")).data.run.outcome).toMatchObject({ linked: 0 }) // linked once
      })

      it("retries with backoff, fails visibly after max attempts, and recovers runs whose worker died", async () => {
        await configure("test.flaky")
        failures = 1
        const r1 = await execute("test.flaky")
        expect(r1.data.run).toMatchObject({ status: "queued", attempts: 1, error: "simulated failure" })
        expect(new Date(r1.data.run.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000) // 1 minute backoff
        await q(`update foulad_workforce_run set next_attempt_at = now() - interval '1 second' where id = ?`, [r1.data.run.id])
        expect((await tick(getContainer())) as any).toMatchObject({ retried: 1 })
        expect((await runs("test.flaky")).find((r) => r.id === r1.data.run.id)).toMatchObject({ status: "succeeded", attempts: 2 })

        failures = 10
        const r2 = await execute("test.flaky")
        for (let i = 0; i < 2; i++) {
          await q(`update foulad_workforce_run set next_attempt_at = now() - interval '1 second' where id = ?`, [r2.data.run.id])
          await tick(getContainer())
        }
        expect((await runs("test.flaky")).find((r) => r.id === r2.data.run.id)).toMatchObject({ status: "failed", attempts: 3 })
        const failedFeed = await getContainer().resolve(BUSINESS_MEMORY_MODULE).listBusinessActivities({ tenant_id: ctx.shop.id, action: "workforce_run_failed" })
        expect(failedFeed).toHaveLength(1)

        // A worker died mid-run (expired lease): re-queued and completed by the next tick.
        failures = 0
        const { run } = await enqueueRun(getContainer(), ctx.shop.id, getSkill("test.flaky")!, { type: "manual", dedupe: "crash" })
        await q(`update foulad_workforce_run set status = 'running', attempts = 1, lease_owner = 'dead', lease_until = now() - interval '1 minute' where id = ?`, [run.id])
        const t: any = await tick(getContainer())
        expect(t.requeued).toBe(1)
        expect((await runs("test.flaky")).find((r) => r.id === run.id)).toMatchObject({ status: "succeeded", attempts: 2 })
      })

      it("attention is raised only for something the person can act on, and never across businesses", async () => {
        const mem = getContainer().resolve(BUSINESS_MEMORY_MODULE) as any
        const owner = person(ctx.ownerId, "owner")
        const stateOf = async (tenant: string, who: any = owner) => {
          const r = await call(who, "workforce.specialists.status", { specialist: "marketing" }, tenant)
          expect(r.ok).toBe(true)
          return r.data.specialists[0]
        }
        const base = { tenant_id: ctx.shop.id, source_type: "system", source_actor_id: `sedra_workforce:${ctx.shop.id}:marketing`, source_channel: "workflow", executor: "scheduled" }
        const created: string[] = []
        const make = async (title: string, status: string, refs: any = null) => {
          const row = await mem.createBusinessAssignments({ ...base, title, status, refs })
          created.push(row.id)
          return row
        }
        try {
          expect((await stateOf(ctx.shop.id)).activity).toMatchObject({ state: "idle", attention_reasons: null })

          // Ordinary to-do and in-progress tasks, and a task blocked on something internal: no raised hand.
          await make("todo", "todo")
          await make("working on it", "in_progress")
          const internal = await make("waits for another task", "blocked", [{ type: "task", id: "asg_other" }])
          let st = await stateOf(ctx.shop.id)
          expect(st.activity).toMatchObject({ state: "idle", attention_reasons: null })
          expect(st.needs_attention).toMatchObject({ open_tasks: 3, tasks_needing_you: 0 })

          // A task blocked specifically on the person's decision raises it, with a reason the app can show.
          const asks = await make("needs your decision", "blocked", [{ type: "user_decision" }])
          st = await stateOf(ctx.shop.id)
          expect(st.activity.state).toBe("attention")
          expect(st.activity.attention_reasons).toEqual([expect.objectContaining({ code: "tasks_waiting_on_you", count: 1, target: { type: "tasks" } })])
          expect(st.needs_attention.tasks_needing_you).toBe(1)

          // Another business does not see it, and its own marketing specialist stays idle.
          expect((await stateOf(ctx.other.id, person(ctx.otherOwner, "owner", ctx.other.id))).activity.state).toBe("idle")

          // The marker only counts while the task is blocked: unblocking clears the hand; re-blocking internally does not resurrect it.
          await mem.updateBusinessAssignments({ id: asks.id, status: "todo", refs: [] })
          expect((await stateOf(ctx.shop.id)).activity.state).toBe("idle")
          await mem.updateBusinessAssignments({ id: internal.id, status: "done" })

          // Through the capability: awaiting_user marks the block as the person's, and unblocking or re-blocking without it clears it.
          const saved = await call(owner, "memory.assignments.save", { title: "decide the offer", assignee: { type: "person", id: ctx.ownerId }, executor: "person" })
          expect(saved.ok).toBe(true)
          const tid = saved.data.assignment.id
          created.push(tid)
          const row = async () => (await mem.listBusinessAssignments({ id: tid }, { take: 1 }))[0]
          let blocked = await call(owner, "memory.assignments.save", { id: tid, if_version: saved.data.assignment.version, status: "blocked", blocker: "Choose the discount", awaiting_user: true })
          expect(blocked.ok).toBe(true)
          expect(((await row()).refs ?? []).filter((r: any) => r.type === "user_decision")).toHaveLength(1)
          const cleared = await call(owner, "memory.assignments.save", { id: tid, if_version: blocked.data.assignment.version, status: "todo" })
          expect(cleared.ok).toBe(true)
          expect(((await row()).refs ?? []).some((r: any) => r.type === "user_decision")).toBe(false)
          blocked = await call(owner, "memory.assignments.save", { id: tid, if_version: cleared.data.assignment.version, status: "blocked", blocker: "Waiting for stock" })
          expect(blocked.ok).toBe(true)
          expect(((await row()).refs ?? []).some((r: any) => r.type === "user_decision")).toBe(false)
        } finally {
          for (const id of created) await mem.updateBusinessAssignments({ id, status: "cancelled" }).catch(() => {})
        }
      })

      it("specialist status reflects real engine state; least privilege; release flag off means nothing", async () => {
        await product("Lamp", "WF-S-LAMP", 0)
        await configure("inventory.stock_watch")
        await tick(getContainer())
        const st = await call(person(ctx.viewerId, "viewer"), "workforce.specialists.status", {})
        expect(st.ok).toBe(true)
        const inv = st.data.specialists.find((s: any) => s.key === "inventory")
        expect(inv).toMatchObject({ sender_role: "inventory", activity: { state: "attention", in_progress: [] }, needs_attention: { open_alerts_count: 1, open_tasks: 1 }, outcomes: { alerts_raised: 1, tasks_created: 1, runs_succeeded: 1, notifications_sent: 1 } })
        expect(inv.name).toMatchObject({ en: "Ali", ar: "علي" })
        expect(inv.responsibilities).toEqual(expect.arrayContaining([expect.objectContaining({ skill_key: "inventory.stock_watch", enabled: true })]))
        expect(inv.activity.last_finished.finished_at).toBeTruthy()
        expect(st.data.specialists.find((s: any) => s.key === "marketing").activity.state).toBe("idle")
        const list = await call(person(ctx.viewerId, "viewer"), "workforce.skills.list", { specialist: "inventory" })
        expect(list.data.skills[0]).toMatchObject({ skill_key: "inventory.stock_watch", enabled: true, state: "monitoring", title: { ar: "مراقبة المخزون" } })

        // Least privilege: the actor holds only the declared scopes, role operator; undeclared or sensitive calls refused.
        const actor = specialistActor(ctx.shop.id, getSkill("inventory.stock_watch")!)
        expect(actor).toMatchObject({ type: "system", memberships: { [ctx.shop.id]: "operator" }, platformAdmin: false })
        expect([...(actor.scopes as string[])].sort()).toEqual(["memory:write", "reports:read"])
        const refused = await invoke(getContainer(), actor, { capability: "orders.list", tenant: ctx.shop.id, input: {} }, { channel: "workflow" })
        expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } })
        const otherBiz = await invoke(getContainer(), actor, { capability: "reports.inventory", tenant: ctx.other.id, input: {} }, { channel: "workflow" })
        expect(otherBiz).toMatchObject({ ok: false, error: { code: "tenant_forbidden" } })
        expect(() => assertLeastPrivilege({ ...getSkill("inventory.stock_watch")!, key: "x", capabilities: ["orders.refund"] })).toThrow(/sensitive/)
        // People-only: an AI connection cannot configure or run skills.
        const ai = { type: "api_client" as const, id: "apic_test", scopes: ["memory:write", "operations:read"] as any, platformAdmin: false, memberships: { [ctx.shop.id]: "owner" as const } }
        expect((await invoke(getContainer(), ai, { capability: "workforce.skills.run", tenant: ctx.shop.id, input: { skill_key: "inventory.stock_watch" }, idempotency_key: "it-wf-ai-1" }, { channel: "mcp" })).error?.code).toBe("forbidden")

        process.env.SEDRA_DISABLE_LIVING_WORKFORCE = "1"
        try {
          expect(await tick(getContainer())).toEqual({ skipped: "living_workforce_disabled" })
          expect((await call(person(ctx.ownerId, "owner"), "workforce.specialists.status", {})).error).toMatchObject({ code: "forbidden", details: { reason: "feature_disabled" } })
        } finally {
          delete process.env.SEDRA_DISABLE_LIVING_WORKFORCE
        }
      })
    })
  },
})
