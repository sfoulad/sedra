import qaBusinessFlags, { QA_SEDRA_APP_1 } from "../../../migration-scripts/qa-business-flags"
import qaSellerApplicationsWithdraw, { decideApplication, type ApplicationFacts } from "../../../migration-scripts/qa-seller-applications-withdraw"
import realBusinessQaExposureReport, { classifyPerson, combine, maskEmail, realBusinessReport } from "../../../migration-scripts/real-business-qa-exposure-report"
import { hashId } from "../qa-metrics-audit"
import flagsRerun from "../../../scripts/qa-business-flags-rerun"
import withdrawRerun from "../../../scripts/qa-seller-applications-withdraw-rerun"
import reportRerun from "../../../scripts/real-business-qa-exposure-report-rerun"

const base: ApplicationFacts = {
  id: "vapp_1", status: "pending", target_exists: true, target_flagged: true, target_handle: "qa-market",
  applicant_exists: true, applicant_user_email: "seller-abc@example.com", applicant_email: "seller-abc@example.com", applicant_flagged: false,
  qa_session_audited: false, qa_session_recorded: false, apple_or_google_sign_in: false, member_of_non_test_business: false,
}

describe("owner-approved QA fixes (2026-11-30)", () => {
  it("qa-sedra-app-1: the pinned id hashes to the hash the #65 deploy audit logged", () => {
    expect(hashId(QA_SEDRA_APP_1.id)).toBe("4b6849aa4b54")
    expect(QA_SEDRA_APP_1).toMatchObject({ handle: "qa-sedra-app-1", hash: "4b6849aa4b54" })
  })

  describe("seller application predicate", () => {
    it("withdraws a pending application of a reserved-email applicant to a test business (the #65 case: unflagged applicant)", () => {
      expect(decideApplication(base)).toEqual({ action: "withdraw", reasons: [], evidence: ["reserved_email"] })
      // A permanent QA handle counts as a test target even before its flag is set.
      expect(decideApplication({ ...base, target_flagged: false, target_handle: "qa-shop" }).action).toBe("withdraw")
    })
    it("never touches a non-pending application", () => {
      for (const status of ["approved", "rejected", "withdrawn"]) expect(decideApplication({ ...base, status }).action).toBe("out_of_scope")
    })
    it("ignores applications with no test signal at all", () => {
      expect(decideApplication({ ...base, target_flagged: false, target_handle: "realshop", applicant_user_email: "layla@gmail.com", applicant_email: "layla@gmail.com" }).action).toBe("out_of_scope")
    })
    it("skips ambiguous ones and says why", () => {
      const cases: [Partial<ApplicationFacts>, string][] = [
        [{ applicant_user_email: "layla@gmail.com", applicant_email: "layla@gmail.com" }, "applicant_not_proven_test_identity"],
        [{ applicant_user_email: "layla@gmail.com", applicant_email: null, applicant_flagged: true }, "applicant_email_not_reserved"],
        [{ applicant_user_email: "layla@gmail.com", qa_session_audited: true }, "applicant_email_not_reserved"],
        [{ applicant_email: "layla@gmail.com" }, "application_email_not_reserved"],
        [{ apple_or_google_sign_in: true }, "applicant_has_apple_or_google_sign_in"],
        [{ member_of_non_test_business: true }, "applicant_member_of_non_test_business"],
        [{ applicant_exists: false, applicant_user_email: null }, "applicant_missing"],
      ]
      for (const [o, reason] of cases) {
        const d = decideApplication({ ...base, ...o })
        expect(d.action).toBe("skip_ambiguous")
        expect(d.reasons).toContain(reason)
      }
    })
    it("a QA applicant with no test target (own store, real marketplace) is not withdrawn", () => {
      expect(decideApplication({ ...base, target_exists: false, target_flagged: false, target_handle: null }).action).toBe("skip_not_test_target")
      expect(decideApplication({ ...base, target_flagged: false, target_handle: "foulad-market" })).toMatchObject({ action: "skip_not_test_target", reasons: ["target_not_test_business"] })
    })
  })

  describe("masking and classification", () => {
    it("masks emails: first letter of a 3+ character local part, domain labels masked, TLD kept", () => {
      expect(maskEmail("John.Smith@Example.com")).toBe("j***@e*****.com")
      expect(maskEmail("john@foulad.com")).toBe("j***@f*****.com")
      expect(maskEmail("abc@shop.co.bh")).toBe("a***@s*****.c*****.bh")
      expect(maskEmail("apple.0123@users.sedra.invalid")).toBe("a***@u*****.s*****.invalid")
      // A 1-2 character local part is never revealed; a 1-character label is fully masked; lengths are not revealed.
      expect(maskEmail("a@b.co")).toBe("***@*****.co")
      expect(maskEmail("ab@foulad.com")).toBe("***@f*****.com")
      expect(maskEmail("abc@verylongcompanyname.com")).toBe("a***@v*****.com")
      expect(maskEmail("weird")).toBe("***")
      expect(maskEmail("trailing@")).toBe("***")
      expect(maskEmail(null)).toBeNull()
      expect(maskEmail("")).toBeNull()
    })
    it("classifies people", () => {
      expect(classifyPerson({ email: "seller-1@example.com" }).class).toBe("qa")
      expect(classifyPerson({ email: "owner@midad-store.demo" }).class).toBe("qa")
      expect(classifyPerson({ email: "layla@gmail.com" }).class).toBe("genuine")
      expect(classifyPerson({ email: "apple.0123456789abcdef@users.sedra.invalid", apple_or_google: true }).class).toBe("genuine")
      expect(classifyPerson({ email: "layla@gmail.com", flagged: true }).class).toBe("ambiguous")
      expect(classifyPerson({ email: "layla@gmail.com", qa_session: true }).class).toBe("ambiguous")
      expect(classifyPerson({ email: "seller-1@example.com", apple_or_google: true }).class).toBe("ambiguous")
      expect(classifyPerson({ email: null }).class).toBe("ambiguous")
      expect(combine("qa", "qa")).toBe("qa")
      expect(combine("genuine", "qa")).toBe("ambiguous")
    })
  })

  describe("real-business report is read only", () => {
    function fakePg(sqlSeen: string[], events: string[]) {
      const trx = {
        raw: async (sql: string) => {
          sqlSeen.push(sql)
          if (/from foulad_tenant where handle/.test(sql)) return { rows: [{ id: "ten_REAL0001", handle: "noqat", status: "active", created_at: new Date("2026-10-01") }] }
          if (/from foulad_tenant_member m\s+left join lateral/.test(sql)) return { rows: [{ actor_id: "user_REAL0001", role: "owner", created_at: new Date(), account_exists: true, email: "layla.real@gmail.com" }] }
          if (/from foulad_api_client ac/.test(sql)) return { rows: [{ id: "apic_X0000001", kind: "ai_assistant", status: "active", created_at: new Date(), test_identity: false, issuer_id: "user_QA000001", email: "qa-1@example.com" }] }
          if (/actor_id in \(/.test(sql)) return { rows: [{ actor_id: "apic_X0000001", tenant_id: "ten_REAL0001", test_business: false }] }
          return { rows: [] }
        },
        rollback: async () => { events.push("rollback") },
        commit: async () => { events.push("commit") },
      }
      return { transaction: async () => trx }
    }
    it("runs every statement in a read-only transaction, reads only, and always rolls back", async () => {
      const sql: string[] = [], events: string[] = []
      const out = await realBusinessReport(fakePg(sql, events))
      expect(sql[0]).toBe("set transaction read only")
      expect(sql[1]).toBe("set local statement_timeout = '20s'")
      expect(sql.slice(2).every((q) => /^\s*select\b/i.test(q))).toBe(true)
      // QA-session lookups on the audit log skip soft-deleted rows (matches the partial indexes).
      expect(sql.filter((q) => /from foulad_audit_log a where/.test(q)).every((q) => /a\.capability = 'auth\.qa_session\.create' and a\.deleted_at is null/.test(q))).toBe(true)
      expect(sql.some((q) => /\b(insert|update|delete|alter|drop|truncate)\b/i.test(q.replace(/deleted_at|updated_at/g, "")))).toBe(false)
      expect(events).toEqual(["rollback"])
      expect(out[0].owners[0]).toMatchObject({ class: "genuine", email: "l***@g*****.com", user_hash: hashId("user_REAL0001"), added_via: "direct" })
      expect(out[0].credentials[0]).toMatchObject({ class: "qa", issuer_class: "qa", seats: [{ tenant_hash: hashId("ten_REAL0001"), test_business: false }] })
    })
    it("logs masked emails and hashes only, prefixed; never fails a deploy", async () => {
      const lines: string[] = []
      const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) }
      const pg = fakePg([], [])
      await realBusinessQaExposureReport({ container: { resolve: (k: string) => (k === "logger" ? logger : pg) } as any })
      expect(lines).toHaveLength(3)
      expect(lines.every((l) => l.startsWith("[sedra] real-business report "))).toBe(true)
      for (const raw of ["layla.real@gmail.com", "qa-1@example.com", "ten_REAL0001", "user_REAL0001", "apic_X0000001", "user_QA000001"]) expect(lines.join("\n")).not.toContain(raw)
      const broken = { resolve: (k: string) => (k === "logger" ? logger : { transaction: async () => { throw new Error("db down") } }) }
      await expect(realBusinessQaExposureReport({ container: broken as any })).resolves.toBeUndefined()
      expect(lines.at(-1)).toMatch(/^WARN \[sedra\] real-business report skipped/)
    })
  })

  it("the write scripts never fail a deploy", async () => {
    const lines: string[] = []
    const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) }
    const boom = () => { throw new Error("db down") }
    const container = { resolve: (k: string) => (k === "logger" ? logger : { raw: boom, listTenants: boom, listVendorApplications: boom }) } as any
    await expect(qaBusinessFlags({ container })).resolves.toBeUndefined()
    await expect(qaSellerApplicationsWithdraw({ container })).resolves.toBeUndefined()
    expect(lines.every((l) => l.startsWith("WARN [sedra]"))).toBe(true)
    // The medusa exec re-run scripts run the same logic and log the same lines.
    const before = lines.length
    await flagsRerun({ container } as any)
    await withdrawRerun({ container } as any)
    await reportRerun({ container: { resolve: (k: string) => (k === "logger" ? logger : { transaction: boom }) } } as any)
    expect(lines.slice(before).map((l) => l.split(":")[0])).toEqual(lines.slice(0, before).map((l) => l.split(":")[0]).concat("WARN [sedra] real-business report skipped"))
  })
})
