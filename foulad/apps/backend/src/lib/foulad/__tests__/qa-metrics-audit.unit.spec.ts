import qaMetricsAuditScript from "../../../migration-scripts/qa-metrics-audit"
import { AUDITED_BUSINESSES, FORMER_SUITE_BUSINESSES } from "../qa-metrics-audit"
import { ensureIndexOn } from "../audit-log-index"

/**
 * The predeploy dry run logs aggregates only. The fake database below answers the identifying queries with raw ids,
 * emails and names (as a real database would hold them) and every other query with rows that also carry such values;
 * none of them may reach the log line.
 */
const RAW_ID = "ten_01M8H7213HZ8F8QN21A9WFA61M"
// Fake record ids, built at run time (placeholders, not secrets): prefix + "_" + 8 x "X".
const fakeId = (prefix: string) => `${prefix}_${"X".repeat(8)}`
const APP_ID = fakeId("vapp"), TENANT_ID_2 = fakeId("ten"), QA_HANDLE_ID = fakeId("ten") + "Q"
const SECRET_STRINGS = ["layla.real@gmail.com", "qa-shopper@sedra-qa.test", "Layla Real", "Noqat Trading", RAW_ID, TENANT_ID_2, QA_HANDLE_ID, APP_ID, fakeId("apic"), fakeId("cus"), fakeId("user"), fakeId("onb")]

function fakeContainer(sqlSeen: string[]) {
  const pg = {
    raw: async (sql: string, b: any[] = []) => {
      sqlSeen.push(sql)
      if (/^\s*(insert|update|delete|alter|drop|create|truncate)\b/i.test(sql)) throw new Error(`write attempted: ${sql.slice(0, 40)}`)
      if (/from foulad_tenant where (id|handle) = \?/.test(sql)) {
        const ref = b[0]
        if (ref === "arab-backup") return { rows: [] }
        return { rows: [{ id: ref === RAW_ID || ref === "qa-sedra-app-1" ? RAW_ID : TENANT_ID_2, handle: ref === RAW_ID ? "qa-sedra-app-1" : ref, name: "Noqat Trading", status: "active", mode: "single", created_at: new Date("2026-11-01"), settings: { test_business: true, onboarding: { application_id: fakeId("onb") } } }] }
      }
      if (/from foulad_vendor_application v\b/.test(sql) && /select v\.id/.test(sql)) {
        return { rows: [{ id: APP_ID, status: "pending", age: "1-7d", target: "test_business", applicant: "not_flagged", applicant_email: "layla.real@gmail.com" }] }
      }
      if (/handle like 'qa-%'/.test(sql)) return { rows: [{ id: QA_HANDLE_ID }] }
      // Aggregate queries: numeric columns only in reality; a careless spread of a row would leak these extras.
      return { rows: [{ n: 1, total: 1, owners: 1, qa_owners: 0, flagged: false, reserved: false, status: "active", mode: "live", kind: "custom", provider: "other", payments: 1, captured: 1, refunds: 0 }] }
    },
  }
  const lines: string[] = []
  const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`), error: (m: string) => lines.push(`ERROR ${m}`) }
  return { container: { resolve: (k: string) => (k === "logger" ? logger : k === "__pg_connection__" ? pg : undefined) } as any, lines }
}

describe("QA metrics dry-run audit", () => {
  it("audits the three permanent QA businesses (qa-sedra-app-1 by id, handle fallback); noqat and arab-backup only as real", () => {
    expect(AUDITED_BUSINESSES).toEqual([{ handle: "qa-shop" }, { handle: "qa-market" }, { handle: "qa-sedra-app-1", id: RAW_ID }])
    expect(AUDITED_BUSINESSES.map((b) => b.handle)).not.toEqual(expect.arrayContaining(["noqat"]))
    expect(FORMER_SUITE_BUSINESSES).toEqual([{ handle: "noqat" }, { handle: "arab-backup" }])
  })
  it("logs one line with aggregates and 12-character hashes only: no emails, names or raw ids; reads only", async () => {
    const sql: string[] = []
    const { container, lines } = fakeContainer(sql)
    await qaMetricsAuditScript({ container })
    expect(lines).toHaveLength(1)
    expect(lines[0].startsWith("[sedra] QA metrics audit (dry run, nothing changed): ")).toBe(true)
    for (const v of SECRET_STRINGS) expect(lines[0]).not.toContain(v)
    expect(lines[0]).not.toMatch(/@|\b(ten|vapp|apic|cus|user|onb)_[0-9A-Z]{6,}/)
    const report = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
    expect(report.businesses.map((b: any) => b.handle)).toEqual(["qa-shop", "qa-market", "qa-sedra-app-1"])
    expect(report.businesses.every((b: any) => b.classification === "permanent_qa")).toBe(true)
    expect(report.businesses[2]).toMatchObject({ exists: true, found_by: "id", handle_matches: true })
    // noqat and arab-backup are real businesses: reported apart, labelled real, never among the QA businesses.
    expect(report.real_businesses_formerly_used_by_suites.map((b: any) => [b.handle, b.classification])).toEqual([["noqat", "real"], ["arab-backup", "real"]])
    expect(report.real_businesses_formerly_used_by_suites[1]).toMatchObject({ exists: false })
    expect(report.businesses[2].tenant_hash).toMatch(/^[0-9a-f]{12}$/)
    expect(report.qa_seller_applications.would_withdraw.id_hashes).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/)])
    expect(sql.every((q) => /^\s*(with|select)\b/i.test(q))).toBe(true)
  })
  it("never fails a deploy", async () => {
    const lines: string[] = []
    const container = { resolve: (k: string) => (k === "logger" ? { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) } : { raw: async () => { throw new Error("db down") } }) } as any
    await expect(qaMetricsAuditScript({ container })).resolves.toBeUndefined()
    expect(lines).toHaveLength(1)
  })
})

describe("non-blocking audit-log index", () => {
  const conn = (state: () => "missing" | "valid" | "invalid", onCreate: () => void = () => {}) => {
    const sql: string[] = []
    return {
      sql,
      query: async (q: string) => {
        sql.push(q)
        if (/indisvalid/.test(q)) { const s = state(); return { rows: s === "missing" ? [] : [{ valid: s === "valid" }] } }
        if (/^create index concurrently/.test(q)) onCreate()
        return { rows: [] }
      },
    }
  }
  it("keeps a valid index, sets a short lock_timeout first and resets the session", async () => {
    const c = conn(() => "valid")
    expect((await ensureIndexOn(c)).status).toBe("exists")
    expect(c.sql[0]).toBe("set lock_timeout = 5000")
    expect(c.sql.some((q) => /^create index/.test(q))).toBe(false)
    expect(c.sql.slice(-2)).toEqual(["reset lock_timeout", "reset statement_timeout"])
  })
  it("drops an INVALID leftover concurrently, then builds concurrently", async () => {
    let st: "missing" | "valid" | "invalid" = "invalid"
    const c = conn(() => st, () => { st = "valid" })
    const r = await ensureIndexOn(c)
    expect(r).toMatchObject({ status: "created", dropped_invalid: true })
    const order = c.sql.filter((q) => /^(drop|create) index/.test(q))
    expect(order[0]).toMatch(/^drop index concurrently if exists "IDX_foulad_audit_log_created_at"/)
    expect(order[1]).toMatch(/^create index concurrently if not exists "IDX_foulad_audit_log_created_at" on "foulad_audit_log" \("created_at"\) where deleted_at is null/)
  })
  it("on failure drops the INVALID leftover and returns failed instead of throwing", async () => {
    let st: "missing" | "valid" | "invalid" = "missing"
    const c = {
      sql: [] as string[],
      query: async (q: string) => {
        c.sql.push(q)
        if (/indisvalid/.test(q)) return { rows: st === "missing" ? [] : [{ valid: false }] }
        if (/^create index concurrently/.test(q)) { st = "invalid"; throw new Error("canceling statement due to lock timeout") }
        if (/^drop index concurrently/.test(q)) st = "missing"
        return { rows: [] }
      },
    }
    const r = await ensureIndexOn(c)
    expect(r).toMatchObject({ status: "failed", dropped_invalid: true })
    expect(r.error).toMatch(/lock timeout/)
    expect(st).toBe("missing")
  })
})
