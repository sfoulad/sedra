import { TENANT_MODULE } from "../../../modules/tenant"
import { actionRefOf, apnsPayload, APNS_BUDGET, enrich, prominenceOf, resolveNotificationActions, senderFrom, targetOf, TARGETS, threadIdOf } from "../notification-meta"
import { ArchiveBody, archiveQuery, compatItem, inboxItems, MarkBody, markQuery, summarySql, summaryTenantOf, inboxSummary } from "../notification-inbox"
import { notifyUsers } from "../push"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"

/** In-memory app-access service: enough of MedusaService's filter semantics for the inbox. */
function fakeAccess(rows: any[] = []) {
  const match = (r: any, f: Record<string, any>) =>
    Object.entries(f).every(([k, v]) => {
      if (Array.isArray(v)) return v.includes(r[k])
      if (v === null) return r[k] === null || r[k] === undefined
      if (v && typeof v === "object" && "$ne" in v) return v.$ne === null ? r[k] !== null && r[k] !== undefined : r[k] !== v.$ne
      if (v && typeof v === "object" && "$lt" in v) return new Date(r[k]).getTime() < new Date(v.$lt).getTime()
      return r[k] === v
    })
  let seq = rows.length
  return {
    rows,
    listAppNotifications: async (f: any, o: any = {}) => rows.filter((r) => match(r, f)).slice(0, o.take ?? 1e9),
    updateAppNotifications: async (u: any[]) => { for (const x of u) Object.assign(rows.find((r) => r.id === x.id), x) },
    createAppNotifications: async (list: any[]) => { for (const x of list) rows.push({ id: `ntf_${++seq}`, read_at: null, created_at: new Date(), ...x }) },
    listPushDevices: async () => [],
  }
}
function container(access: any, office: any = {}) {
  const logs: string[] = []
  return {
    logs,
    resolve: (k: string) => {
      if (k === APP_ACCESS_MODULE) return access
      if (k === BUSINESS_MEMORY_MODULE) return { listWorkspaceSettings: async () => [{ office }] }
      if (k === "logger") return { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) }
      // No test businesses in these fixtures (qa-visibility.ts looks them up with raw SQL).
      if (k === "__pg_connection__") return { raw: async () => ({ rows: [] }) }
      if (k === "user") return { retrieveUser: async () => ({ id: "u", metadata: {} }) }
      // Every recipient in these fixtures is a member (and platform administrator), so the central delivery check keeps them.
      if (k === TENANT_MODULE) return {
        listTenantMembers: async (f: any) => [].concat(f.actor_id).map((id: string) => ({ actor_id: id, tenant_id: f.tenant_id })),
        listPlatformAdmins: async (f: any) => [].concat(f.user_id).map((id: string) => ({ user_id: id })),
      }
      throw new Error(`unexpected ${k}`)
    },
  }
}

describe("notification prominence (CORE-105)", () => {
  it.each([
    [{ type: "approval", approval_id: "apr_1" }, "info", true],
    [{ type: "api_client_consent", api_client_id: "cl_1", tenant_id: "t1" }, "info", true],
    [{ type: "verification_review", tenant_id: "t1" }, "info", true],
    [{ type: "application", event: "created", application_id: "app_1" }, "info", true],
    [{ type: "application", event: "decided", application_id: "app_1" }, "info", false],
    [{ type: "business_verification", tenant_id: "t1", status: "info_required" }, "warning", true],
    [{ type: "business_verification", tenant_id: "t1", status: "expiring_soon" }, "warning", false],
    [{ type: "business_verification", tenant_id: "t1", status: "suspended" }, "critical", false],
    [{ type: "business_verification", tenant_id: "t1", status: "revoked" }, "critical", false],
    [{ type: "business_verification", tenant_id: "t1", status: "verified" }, "info", false],
    [{ type: "account_security", event: "phone_changed" }, "critical", false],
    [{ type: "platform_alert", alert: "email_budget" }, "critical", false],
    [{ type: "order", order_id: "o1" }, "info", false],
    [{ type: "general" }, "info", false],
  ])("%j -> %s, requires_action %s", (data, severity, requiresAction) => {
    expect(prominenceOf(data)).toEqual({ severity, requires_action: requiresAction })
  })

  it("callers can override severity and requires_action", async () => {
    const e = await enrich(container(fakeAccess()), { title: "t", body: "b", data: { type: "order", order_id: "o1", tenant_id: "t1" }, severity: "critical", requires_action: true })
    expect(e).toMatchObject({ severity: "critical", requires_action: true })
    const off = await enrich(container(fakeAccess()), { title: "t", body: "b", data: { type: "approval", approval_id: "a1", tenant_id: "t1" }, requires_action: false })
    expect(off).toMatchObject({ requires_action: false, action_ref: null })
  })

  it("every type has a target; ids come from the data", () => {
    expect(targetOf({ type: "approval", approval_id: "apr_1" })).toEqual({ kind: "approval", id: "apr_1" })
    expect(targetOf({ type: "order", order_id: "order_1" })).toEqual({ kind: "order", id: "order_1" })
    expect(targetOf({ type: "business_verification", tenant_id: "t1" })).toEqual({ kind: "business_verification", id: "t1" })
    expect(targetOf({ type: "account_security" })).toEqual({ kind: "account_security", id: null })
    // Helpdesk (docs/contracts/helpdesk.md): both sides open the conversation.
    expect(targetOf({ type: "conversation", conversation_id: "cnv_1" })).toEqual({ kind: "conversation", id: "cnv_1" })
    expect(targetOf({ type: "helpdesk_admin", conversation_id: "cnv_1" })).toEqual({ kind: "conversation", id: "cnv_1" })
    expect(targetOf({ type: "something_new" })).toEqual({ kind: "inbox", id: null })
    expect(Object.keys(TARGETS).sort()).toEqual(["account_security", "accounting_setup", "ai_connection", "api_client_consent", "application", "application_decision", "approval", "booking", "business_review", "business_verification", "campaign", "campaign_opportunity", "conversation", "customer_request", "general", "helpdesk_admin", "onboarding", "order", "platform_alert", "qa_monitoring", "verification_review", "website_schedule", "website_status"])
  })

  it("action refs identify the pending decision", () => {
    expect(actionRefOf({ type: "approval", approval_id: "apr_1" })).toBe("approval:apr_1")
    expect(actionRefOf({ type: "api_client_consent", api_client_id: "c1", tenant_id: "t1" })).toBe("api_client_consent:c1:t1")
    expect(actionRefOf({ type: "order", order_id: "o" })).toBeNull()
  })
})

describe("grouping keys: tenant_id, sender, thread-id", () => {
  it("thread-id is <tenant_id or account>.<specialist or general>", () => {
    expect(threadIdOf("ten_1", "finance")).toBe("ten_1.finance")
    expect(threadIdOf(null, null)).toBe("account.general")
    expect(threadIdOf(null, "manager")).toBe("account.manager")
  })

  it("APNs payload carries thread-id, tenant_id, sender, target and prominence; never a flat display_name", async () => {
    const c = container(fakeAccess(), { specialists: { finance: { display_name: "Huda" } } })
    const e = await enrich(c, { title: "Approval needed", body: "Refund", data: { type: "approval", approval_id: "apr_1", tenant_id: "ten_1", specialist: "finance", display_name: "Spoof" } })
    const p: any = apnsPayload(e)
    expect(p.aps).toEqual({ alert: { title: "Approval needed", body: "Refund" }, sound: "default", "thread-id": "ten_1.finance" })
    expect(p).toMatchObject({ type: "approval", tenant_id: "ten_1", specialist: "finance", severity: "info", requires_action: true, target: { kind: "approval", id: "apr_1" } })
    expect(p.sender).toMatchObject({ key: "finance", display_name: "Huda", role: { en: "Finance", ar: "المالية" }, avatar_ref: expect.stringMatching(/^look:v1:/) })
    expect(p.sender.specialist_id).toMatch(/^spc_/)
    expect("display_name" in p).toBe(false)
    expect("display_name" in e.data).toBe(false)
  })

  it("account-level notifications: tenant_id null, Sedra as sender, thread account.general", async () => {
    const e = await enrich(container(fakeAccess()), { title: "Phone changed", body: "b", data: { type: "account_security", event: "phone_changed" } })
    const p: any = apnsPayload(e)
    expect(p.tenant_id).toBeNull()
    expect(p.aps["thread-id"]).toBe("account.general")
    expect(p.sender).toEqual({ key: "general", display_name: "Sedra", role: { en: "Sedra", ar: "سيدرا" }, avatar_ref: null, name: { en: "Sedra", ar: "سيدرا" }, specialist_id: null })
    expect(p.severity).toBe("critical")
  })

  it("sender from the registry uses defaults without a business", () => {
    expect(senderFrom("sales", null)).toMatchObject({ key: "sales", display_name: "Sara", role: { en: "Sales" }, specialist_id: null })
    expect(senderFrom("nope", "t1").key).toBe("general")
  })

  it("notifyUsers stores grouping and prominence columns on every inbox row", async () => {
    const access = fakeAccess()
    await notifyUsers(container(access), ["u1", "u2"], { title: "t", body: "b", data: { type: "approval", approval_id: "apr_9", tenant_id: "ten_1", capability: "orders.refund" } })
    expect(access.rows).toHaveLength(2)
    for (const r of access.rows) {
      expect(r).toMatchObject({ tenant_id: "ten_1", specialist: "finance", severity: "info", requires_action: true, action_ref: "approval:apr_9", type: "approval" })
      expect(r.data.sender.key).toBe("finance")
      expect(r.data.target).toEqual({ kind: "approval", id: "apr_9" })
    }
  })
})

describe("inbox marking: one UPDATE, always scoped to the caller", () => {
  const knex = require("knex")({ client: "pg" })
  const now = new Date("2026-11-30T12:00:00Z")
  const sql = (b: any, read: boolean, user = "me") => markQuery(knex, user, MarkBody.parse(b), read, now).toSQL()

  it("ids are intersected with the caller's own rows (another person's ids match nothing)", () => {
    const q = sql({ ids: ["x1", "n1"] }, true)
    expect(q.method).toBe("update")
    expect(q.sql).toBe('update "foulad_app_notification" set "read_at" = ?, "updated_at" = ? where "user_id" = ? and "deleted_at" is null and "read_at" is null and "id" in (?, ?)')
    expect(q.bindings).toEqual([now, now, "me", "x1", "n1"])
  })

  it("filters: tenant, specialist, before; account and general mean null", () => {
    expect(sql({ tenant_id: "t1", specialist: "finance", before: "2026-11-30T00:00:00Z" }, true).sql).toBe(
      'update "foulad_app_notification" set "read_at" = ?, "updated_at" = ? where "user_id" = ? and "deleted_at" is null and "read_at" is null and "tenant_id" = ? and "specialist" = ? and "created_at" < ?'
    )
    expect(sql({ tenant_id: "account", specialist: "general" }, false).sql).toBe(
      'update "foulad_app_notification" set "read_at" = ?, "updated_at" = ? where "user_id" = ? and "deleted_at" is null and "read_at" is not null and "tenant_id" is null and "specialist" is null'
    )
    expect(sql({ tenant_id: null }, false).bindings).toEqual([null, now, "me"])
  })

  it("all: true still only touches the caller's rows", () => {
    const q = sql({ all: true }, true, "someone")
    expect(q.sql).toContain('where "user_id" = ?')
    expect(q.bindings).toEqual([now, now, "someone"])
  })

  it("no caller, no update", () => {
    expect(() => markQuery(knex, "", MarkBody.parse({ all: true }), true)).toThrow()
  })

  it("requires ids, all or a filter; rejects unknown fields and specialists", () => {
    expect(MarkBody.safeParse({}).success).toBe(false)
    expect(MarkBody.safeParse({ user_id: "other", all: true }).success).toBe(false)
    expect(MarkBody.safeParse({ specialist: "ceo" }).success).toBe(false)
    expect(MarkBody.safeParse({ ids: ["n1"] }).success).toBe(true)
    expect(MarkBody.safeParse({ tenant_id: null }).success).toBe(true)
  })
})

describe("Sedra-Apple compat guard: top-level specialist and origin are strings or null", () => {
  const ok = (v: unknown, keys: string[]) => v === null || (typeof v === "string" && keys.includes(v))
  const KEYS = ["manager", "sales", "finance", "inventory", "marketing", "support"]
  const row = (over: any) => ({ id: "n", title: "t", body: "b", tenant_id: "t1", created_at: new Date(), read_at: null, specialist: null, data: null, ...over })

  it("every notification type, written through notifyUsers, lists with a string-or-null specialist", async () => {
    const access = fakeAccess()
    for (const type of Object.keys(TARGETS)) {
      await notifyUsers(container(access), ["me"], { title: type, body: "b", data: { type, tenant_id: "t1", approval_id: "a", capability: "orders.refund" } })
    }
    const items = await inboxItems(container(access), access.rows)
    expect(items).toHaveLength(Object.keys(TARGETS).length)
    for (const it of items as any[]) {
      expect(ok(it.specialist, KEYS)).toBe(true)
      expect("origin" in it ? it.origin === null || typeof it.origin === "string" : true).toBe(true)
      expect("display_name" in it.data).toBe(false)
    }
  })

  it.each([
    ["object specialist in data", row({ type: "approval", data: { type: "approval", specialist: { key: "finance" } } })],
    ["number specialist in data", row({ type: "order", data: { type: "order", specialist: 7 } })],
    ["unknown specialist string", row({ type: "order", data: { type: "order", specialist: "ceo" } })],
    ["object in the column", row({ type: "order", specialist: { key: "sales" } })],
    ["object origin", row({ type: "general", origin: { kind: "ai" } })],
    ["number origin", row({ type: "general", origin: 3 })],
    ["legacy row without data", row({ type: "approval", data: null, tenant_id: null })],
  ])("legacy row: %s", async (_label, r) => {
    const [it]: any = await inboxItems(container(fakeAccess()), [r])
    expect(it.specialist).toBeNull()
    if ("origin" in it) expect(it.origin).toBeNull()
    expect(it.data.sender.key).toBe("general")
  })

  it("keeps a valid key and a string origin", () => {
    expect(compatItem({ specialist: "finance", origin: "system" })).toEqual({ specialist: "finance", origin: "system" })
    expect(compatItem({ specialist: "finance" })).toEqual({ specialist: "finance" })
  })
})

describe("APNs 4 KB guard", () => {
  it("a long Arabic approval stays under the budget: sender role/name dropped first, then the body shortened", async () => {
    const body = "يرجى الموافقة على استرداد مبلغ الطلب رقم ١٢٣٤٥ للعميلة فاطمة بسبب تلف المنتج أثناء الشحن. ".repeat(60)
    const e = await enrich(container(fakeAccess(), { specialists: { finance: { display_name: "زين المالية" } } }), {
      title: "مدينة الورد للتجارة: مطلوب موافقة", body, data: { type: "approval", approval_id: "apr_1", tenant_id: "ten_1", specialist: "finance" },
    })
    const p: any = apnsPayload(e)
    const size = Buffer.byteLength(JSON.stringify(p), "utf8")
    expect(size).toBeLessThanOrEqual(APNS_BUDGET)
    expect(size).toBeGreaterThan(APNS_BUDGET - 200) // shortened, not emptied
    expect(p.sender).toEqual({ key: "finance", display_name: "زين المالية", avatar_ref: expect.stringMatching(/^look:v1:/), specialist_id: expect.stringMatching(/^spc_/) })
    expect(p.aps.alert.title).toBe("مدينة الورد للتجارة: مطلوب موافقة")
    expect(p.aps.alert.body.endsWith("…")).toBe(true)
    expect(body.startsWith(p.aps.alert.body.slice(0, -1))).toBe(true)
    expect(p.aps.alert.body).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(p.aps["thread-id"]).toBe("ten_1.finance")
    expect(p).toMatchObject({ requires_action: true, target: { kind: "approval", id: "apr_1" }, tenant_id: "ten_1" })
    // The inbox keeps the full text.
    expect(e.body).toBe(body)
  })

  it("a long title is shortened too; small payloads are untouched", async () => {
    const e = await enrich(container(fakeAccess()), { title: "😀".repeat(2000), body: "b", data: { type: "account_security" } })
    const p: any = apnsPayload(e)
    expect(Buffer.byteLength(JSON.stringify(p), "utf8")).toBeLessThanOrEqual(APNS_BUDGET)
    expect(Array.from(p.aps.alert.title).every((ch: any) => ch === "😀" || ch === "…")).toBe(true)
    const small: any = apnsPayload(await enrich(container(fakeAccess()), { title: "t", body: "b", data: { type: "order", order_id: "o", tenant_id: "t1" } }))
    expect(small.sender.role).toEqual({ en: "Sales", ar: "المبيعات" })
    expect(small.aps.alert).toEqual({ title: "t", body: "b" })
  })
})

describe("resolution clears requires_action", () => {
  it("stamps action_resolved_at on the matching unresolved rows only", async () => {
    const access = fakeAccess([
      { id: "a", action_ref: "approval:apr_1", requires_action: true, action_resolved_at: null },
      { id: "b", action_ref: "approval:apr_2", requires_action: true, action_resolved_at: null },
    ])
    expect(await resolveNotificationActions(container(access), ["approval:apr_1"])).toBe(1)
    expect(access.rows[0]).toMatchObject({ requires_action: false, action_resolved_at: expect.any(Date) })
    expect(access.rows[1]).toMatchObject({ requires_action: true, action_resolved_at: null })
  })

  it("inbox items report requires_action false once resolved and fill sender/target for older rows", async () => {
    const items = await inboxItems(container(fakeAccess()), [
      { id: "n1", type: "approval", title: "t", body: "b", tenant_id: "t1", specialist: null, data: { type: "approval", approval_id: "a1", specialist: "finance", display_name: "Flat" }, requires_action: true, action_resolved_at: new Date(), created_at: new Date(), read_at: null },
    ])
    expect(items[0]).toMatchObject({ requires_action: false, specialist: "finance", severity: "info", target: { kind: "approval", id: "a1" } })
    expect(items[0].data.sender.key).toBe("finance")
    expect("display_name" in items[0].data).toBe(false)
  })
})

describe("inbox archive: one soft-delete UPDATE, always scoped to the caller", () => {
  const knex = require("knex")({ client: "pg" })
  const now = new Date("2026-12-02T12:00:00Z")
  const sql = (b: any, user = "me") => archiveQuery(knex, user, ArchiveBody.parse(b), now).toSQL()

  it("ids are intersected with the caller's own live rows; unresolved action-required items are skipped", () => {
    const q = sql({ ids: ["x1", "n1"] })
    expect(q.method).toBe("update")
    expect(q.sql).toBe('update "foulad_app_notification" set "deleted_at" = ?, "updated_at" = ? where "user_id" = ? and "deleted_at" is null and "id" in (?, ?) and not ("requires_action" = ? and "action_resolved_at" is null)')
    expect(q.bindings).toEqual([now, now, "me", "x1", "n1", true])
  })

  it("include_action_required drops the guard; filters combine; user_id is always the first condition", () => {
    const q = sql({ tenant_id: "t1", specialist: "sales", all: true, include_action_required: true })
    expect(q.sql).toBe('update "foulad_app_notification" set "deleted_at" = ?, "updated_at" = ? where "user_id" = ? and "deleted_at" is null and "tenant_id" = ? and "specialist" = ?')
    expect(sql({ tenant_id: "account" }).sql).toContain('"tenant_id" is null')
    expect(sql({ specialist: "general" }).sql).toContain('"specialist" is null')
  })

  it("rejects an empty body, unknown keys and a missing caller", () => {
    expect(ArchiveBody.safeParse({}).success).toBe(false)
    expect(ArchiveBody.safeParse({ ids: ["a"], user_id: "other" }).success).toBe(false)
    expect(() => archiveQuery(knex, "", ArchiveBody.parse({ all: true }))).toThrow()
  })
})

describe("notification summary tenant scope", () => {
  it("binds the caller first and adds no tenant condition without tenant_id (unchanged)", () => {
    const { sql, params } = summarySql("user_a", "specialist")
    expect(params).toEqual(["user_a"])
    expect(sql).not.toMatch(/tenant_id = \?/)
    expect(sql).not.toMatch(/tenant_id is null\s*(\)|$)/m)
  })
  it("scopes to one business with a bound parameter, still after the caller", () => {
    const { sql, params } = summarySql("user_a", "tenant", { tenantId: "ten_1" })
    expect(params).toEqual(["user_a", "ten_1"])
    expect(sql).toContain("user_id = ?")
    expect(sql).toContain("and tenant_id = ?")
  })
  it("tenant_id=account selects account-level rows only, like the list", () => {
    const { sql, params } = summarySql("user_a", "specialist", { tenantId: "account" })
    expect(params).toEqual(["user_a"])
    expect(sql).toContain("and tenant_id is null")
  })
  it("keeps test businesses hidden together with the tenant scope", () => {
    expect(summarySql("u", "specialist", { tenantId: "ten_1", hideTest: true }).sql).toMatch(/tenant_id = \?.*tenant_id not in/s)
  })
  it("validates tenant_id", () => {
    expect(summaryTenantOf({})).toBeUndefined()
    expect(summaryTenantOf({ tenant_id: "ten_1" })).toBe("ten_1")
    expect(() => summaryTenantOf({ tenant_id: "" })).toThrow()
  })
  it("an unknown tenant yields empty totals", async () => {
    let seen: any
    const c = { resolve: () => ({ raw: async (sql: string, p: any[]) => { seen = p; return { rows: [] } } }) }
    expect(await inboxSummary(c as any, "user_a", "specialist", { tenantId: "ten_nope" })).toEqual({ group_by: "specialist", groups: [], totals: { unread: 0, requires_action: 0 } })
    expect(seen).toEqual(["user_a", "ten_nope"])
  })
})
