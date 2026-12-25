/**
 * D15 customer data lifecycle (owner decisions 2026-12-02): inactive accounts closed after 24 months with a 30 day
 * notice, 12 month retention of sign-in security records, legal/security holds, inert with the flag off, idempotent.
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
const WRITE = /^\s*(delete\s+from|update|insert\s+into)\s+"?([a-z_]+)"?/i
const GOOGLE_ROW = { provider: "sedra_google", entity_id: "g1", auth_identity_id: "ai1", user_metadata: { email: "a@gmail.com", email_verified: true, email_authoritative: true } }
const erase = jest.fn(async (..._a: any[]) => ({ deleted: true }))
jest.mock("../customers", () => ({ eraseCustomer: (...a: any[]) => erase(...a) }))
jest.mock("../email", () => ({ sendEmail: jest.fn() }))
import { LIFECYCLE_STATEMENTS, LIFECYCLE_WRITE_ALLOWLIST, PROTECTED_TRANSACTION_TABLES, CLOSURE_NOTICE_KEY, HOLD_KEY, INACTIVE_CLOSE_MONTHS, INACTIVE_NOTICE_DAYS, LAST_SIGN_IN_KEY, SIGN_IN_RECORD_RETENTION_MONTHS, runCustomerLifecycle, touchLastSignIn } from "../customer-lifecycle"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const ON = { [FLAG]: "1" }
const NOW = new Date("2026-12-02T00:00:00Z")
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

function world(rows: { notice?: any[]; due?: any[]; idents?: Record<string, any[]> } = {}) {
  const sql: { q: string; p: any[] }[] = []
  const updates: any[] = []
  const customers: Record<string, any> = {}
  const audits: any[] = []
  const c: any = {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async (q: string, p: any[] = []) => { sql.push({ q, p }); if (q.includes("from auth_identity ai")) return { rows: rows.idents?.[p[0]] ?? [] }; if (q.includes("sedra_closure_notice_at') is null")) return { rows: rows.notice ?? [] }; if (q.includes("<= ?") && q.startsWith("select id from customer")) return { rows: rows.due ?? [] }; if (q.startsWith("delete from foulad_audit_log")) return { rows: [{ id: "a1" }, { id: "a2" }] }; if (q.startsWith("delete from foulad_sms_counter")) return { rows: [{ id: "s1" }] }; return { rows: [] } } }
      if (k === "agent_governance" || String(k).includes("governance")) return { createAuditLogs: async (r: any) => { audits.push(r) } }
      if (k === Modules.ORDER || k === Modules.PAYMENT || k === Modules.CART) throw new Error(`lifecycle touched ${String(k)}`)
      if (k === Modules.CUSTOMER) return { updateCustomers: async (id: string, d: any) => { updates.push({ id, ...d }); customers[id] = { ...(customers[id] ?? {}), ...d } }, listCustomers: async (f: any) => (customers[f.id] ? [customers[f.id]] : []) }
      throw new Error(`unexpected ${k}`)
    },
  }
  return { c, sql, updates, customers, audits }
}

beforeEach(() => { erase.mockClear(); process.env[FLAG] = "0" })

describe("constants", () => {
  it("are the owner's numbers", () => { expect([INACTIVE_CLOSE_MONTHS, INACTIVE_NOTICE_DAYS, SIGN_IN_RECORD_RETENTION_MONTHS]).toEqual([24, 30, 12]) })
})

describe("runCustomerLifecycle", () => {
  it("switch opted out (0): does nothing and touches no table", async () => {
    const w = world({ notice: [{ id: "cus_1", email: "a@b.com", metadata: {} }], due: [{ id: "cus_1" }] })
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: { [FLAG]: "0" } })
    expect(r).toMatchObject({ skipped: "flag_off", noticed: 0, closed: 0 })
    expect(w.sql).toEqual([]); expect(erase).not.toHaveBeenCalled()
  })
  it("a platform hold pauses closures and the purge", async () => {
    const w = world({ due: [{ id: "cus_1" }] })
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: { ...ON, SEDRA_RETENTION_HOLD: "1" } })
    expect(r).toMatchObject({ held: true, closed: 0, audit_purged: 0 })
    expect(w.sql).toEqual([]); expect(erase).not.toHaveBeenCalled()
  })
  const GOOGLE = { provider: "sedra_google", entity_id: "g1", auth_identity_id: "ai1", user_metadata: { email: "a@gmail.com", email_verified: true, email_authoritative: true } }
  it("notices an account 30 days from the 24 month mark ONCE, by its verified email, and records the notice", async () => {
    const w = world({ notice: [{ id: "cus_1", email: "a@b.com", metadata: { preferred_language: "ar" } }, { id: "cus_2", email: "phone.x@customers.sedra.invalid", metadata: {} }, { id: "cus_3", email: "typed@unverified.com", metadata: {} }], idents: { cus_1: [GOOGLE] } })
    const notify = jest.fn(async () => undefined)
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify })
    // cus_1 has a verified email; cus_2 (phone only) and cus_3 (an unverified typed address) have no verified channel: not noticed, so never closed.
    expect(notify).toHaveBeenCalledTimes(1)
    expect((notify.mock.calls[0] as any[])[0]).toBe("a@gmail.com")
    expect((notify.mock.calls[0] as any[])[1].text).toContain("30")
    expect(r).toMatchObject({ noticed: 1, no_channel: 2 })
    expect(w.updates).toEqual([{ id: "cus_1", metadata: expect.objectContaining({ [CLOSURE_NOTICE_KEY]: NOW.toISOString(), sedra_closure_notice_channel: "email" }) }])
    expect(w.audits.map((a) => a.capability)).toEqual(["customer.lifecycle.closure_notice"])
    expect(JSON.stringify(w.audits)).not.toContain("gmail")
    const q = w.sql.find((s) => s.q.includes("sedra_closure_notice_at') is null"))!
    expect(new Date(q.p[0]).toISOString().slice(0, 10)).toBe("2024-11-02")
    expect(q.q).toContain(HOLD_KEY)
    expect(q.q).toContain(LAST_SIGN_IN_KEY)
  })
  it("a failed notice is retried next run and never leads to closure", async () => {
    const w = world({ notice: [{ id: "cus_1", email: "a@b.com", metadata: {} }], idents: { cus_1: [GOOGLE] } })
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify: async () => { throw new Error("no provider") } })
    expect(r).toMatchObject({ noticed: 0, notice_failed: 1, closed: 0 })
    expect(w.updates).toEqual([])
  })
  it("closes only accounts noticed at least 30 days ago and inactive for 24 months, through the customer's own erasure (orders stay)", async () => {
    const w = world({ due: [{ id: "cus_9" }], idents: { cus_9: [GOOGLE] } })
    w.customers.cus_9 = { id: "cus_9", created_at: "2023-01-01T00:00:00Z", metadata: { [CLOSURE_NOTICE_KEY]: "2026-10-01T00:00:00Z" } }
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify: async () => undefined })
    expect(erase).toHaveBeenCalledWith(w.c, "cus_9", "DELETE")
    expect(r.closed).toBe(1)
    expect(w.updates.at(-1)).toMatchObject({ id: "cus_9", metadata: { sedra_closed_reason: "inactive_24_months" } })
    const q = w.sql.find((s) => s.q.startsWith("select id from customer"))!
    expect(new Date(q.p[0]).toISOString().slice(0, 10)).toBe("2026-11-02") // notice at least 30 days ago
    expect(new Date(q.p[1]).toISOString().slice(0, 10)).toBe("2024-12-02") // last sign-in older than 24 months
    expect(q.q).toContain("sedra_erased_at") // idempotent: a closed account is skipped
    expect(erase.mock.calls.every((a) => a[2] === "DELETE")).toBe(true)
    expect(w.sql.some((s) => /delete from "?order/i.test(s.q))).toBe(false)
  })
  it("a phone-only account (no verified email) is NEVER auto-closed, even with a notice marker and 24 months of inactivity; the purge still runs", async () => {
    const w = world({ due: [{ id: "cus_phone" }, { id: "cus_mail" }], idents: { cus_mail: [GOOGLE] } })
    for (const id of ["cus_phone", "cus_mail"]) w.customers[id] = { id, created_at: "2023-01-01T00:00:00Z", metadata: { [CLOSURE_NOTICE_KEY]: "2026-10-01T00:00:00Z" } }
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify: async () => undefined })
    expect(erase).toHaveBeenCalledTimes(1)
    expect(erase).toHaveBeenCalledWith(w.c, "cus_mail", "DELETE")
    expect(erase).not.toHaveBeenCalledWith(w.c, "cus_phone", "DELETE")
    expect(r).toMatchObject({ closed: 1, exempt_no_verified_email: 1, audit_purged: 2 }) // the 12 month purge still applies
    expect(w.updates.some((u) => u.id === "cus_phone")).toBe(false)
  })
  it("a sign-in after the query (a fresh activity marker) cancels the closure at closure time", async () => {
    const w = world({ due: [{ id: "cus_back" }], idents: { cus_back: [GOOGLE] } })
    w.customers.cus_back = { id: "cus_back", created_at: "2023-01-01T00:00:00Z", metadata: { [CLOSURE_NOTICE_KEY]: "2026-10-01T00:00:00Z", [LAST_SIGN_IN_KEY]: "2026-11-30T00:00:00Z" } }
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify: async () => undefined })
    expect(erase).not.toHaveBeenCalled(); expect(r).toMatchObject({ closed: 0, skipped_active: 1 })
  })
  it("purges sign-in security records older than 12 months, except customers on hold, and not other audit entries", async () => {
    const w = world()
    const r = await runCustomerLifecycle(w.c, { now: NOW, env: ON })
    expect(r).toMatchObject({ audit_purged: 2, counters_purged: 1 })
    const q = w.sql.find((s) => s.q.startsWith("delete from foulad_audit_log"))!
    expect(new Date(q.p[0]).toISOString().slice(0, 10)).toBe("2025-12-02")
    expect(q.q).toContain("actor_type = 'customer'")
    expect(q.q).toContain(HOLD_KEY)
    expect(q.p.slice(1)).toContain("customer.phone.%")
    expect(q.p.some((p) => String(p).startsWith("customer.account.erase"))).toBe(false)
  })
})

describe("touchLastSignIn", () => {
  it("flag off: writes nothing", async () => {
    const w = world(); w.customers["cus_1"] = { id: "cus_1", metadata: {} }
    await touchLastSignIn(w.c, "cus_1", NOW)
    expect(w.updates).toEqual([])
  })
  it("flag on: marks activity at most once a day and cancels a pending closure notice", async () => {
    process.env[FLAG] = "1"
    const w = world(); w.customers["cus_1"] = { id: "cus_1", metadata: { keep: 1 } }
    await touchLastSignIn(w.c, "cus_1", NOW)
    expect(w.updates).toHaveLength(1)
    await touchLastSignIn(w.c, "cus_1", new Date(NOW.getTime() + 3600_000))
    expect(w.updates).toHaveLength(1)
    w.customers["cus_1"].metadata[CLOSURE_NOTICE_KEY] = "2026-11-01T00:00:00Z"
    await touchLastSignIn(w.c, "cus_1", new Date(NOW.getTime() + 7200_000))
    expect(w.updates).toHaveLength(2)
    expect(w.customers["cus_1"].metadata[CLOSURE_NOTICE_KEY]).toBeUndefined()
    expect(w.customers["cus_1"].metadata.keep).toBe(1)
  })
  it("an erased account is never revived", async () => {
    process.env[FLAG] = "1"
    const w = world(); w.customers["cus_1"] = { id: "cus_1", metadata: { sedra_erased_at: "x" } }
    await touchLastSignIn(w.c, "cus_1", NOW)
    expect(w.updates).toEqual([])
  })
})

describe("transaction records are protected (owner 2026-12-02)", () => {
  it("the lifecycle runs only fixed named statements: the writes are the two allowlisted deletes, no statement names a transaction table", () => {
    expect(Object.keys(LIFECYCLE_STATEMENTS).sort()).toEqual(["closureDue", "erasureStarted", "noticeCandidates", "signInAuditPurge", "smsCounterPurge"])
    for (const st of Object.values(LIFECYCLE_STATEMENTS) as { writes: string | null; sql: string }[]) {
      if (st.writes) expect(LIFECYCLE_WRITE_ALLOWLIST as readonly string[]).toContain(st.writes)
      else expect(st.sql.trim()).toMatch(/^select /i)
      for (const t of PROTECTED_TRANSACTION_TABLES) expect(new RegExp(`(from|join|update|into)\\s+"?${t}"?(\\s|$)`, "i").test(st.sql)).toBe(false)
    }
    expect(LIFECYCLE_WRITE_ALLOWLIST.filter((t) => (PROTECTED_TRANSACTION_TABLES as readonly string[]).includes(t))).toEqual([])
  })
  it("a full run (notice, closure, purge) writes only allowlisted tables and never resolves the order, payment or cart module", async () => {
    const w = world({ notice: [{ id: "cus_1", email: "a@b.com", metadata: {} }], due: [{ id: "cus_9" }], idents: { cus_1: [GOOGLE_ROW], cus_9: [GOOGLE_ROW] } })
    w.customers.cus_9 = { id: "cus_9", created_at: "2023-01-01T00:00:00Z", metadata: { [CLOSURE_NOTICE_KEY]: "2026-10-01T00:00:00Z" } }
    await runCustomerLifecycle(w.c, { now: NOW, env: ON, notify: async () => undefined })
    const writes = w.sql.map((s) => WRITE.exec(s.q)?.[2]?.toLowerCase()).filter(Boolean) as string[]
    expect(writes.length).toBeGreaterThan(0)
    for (const t of writes) expect(LIFECYCLE_WRITE_ALLOWLIST as readonly string[]).toContain(t)
    for (const t of PROTECTED_TRANSACTION_TABLES) expect(writes).not.toContain(t)
  })
  it("the purge keeps audit entries tied to orders and payments: it selects sign-in capabilities only", async () => {
    const w = world()
    await runCustomerLifecycle(w.c, { now: NOW, env: ON })
    const q = w.sql.find((s) => s.q.startsWith("delete from foulad_audit_log"))!
    const patterns = q.p.slice(1).map(String)
    expect(patterns.length).toBeGreaterThan(0)
    for (const bad of ["orders.", "order.", "payments.", "payment.", "refund", "invoice", "receipt", "bookings.", "customer.account.erase"]) expect(patterns.some((p) => p.replace("%", "").startsWith(bad) || bad.startsWith(p.replace("%", "")))).toBe(false)
    expect(q.q).toContain("actor_type = 'customer'")
  })
})
