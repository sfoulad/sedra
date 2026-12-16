import { erpContractViolation } from "../erp/events"
import { buildBankAccountEvent, buildDepartmentEvent, buildStatementEvent, buildVatCloseEvent, eventIdFor } from "../erp/purchasing"

const actor = { type: "user", id: "u1" }
const id = (t: any) => eventIdFor(t, "ten_1", actor, "key-12345678")

describe("ERP banking, departments and VAT close contracts", () => {
  it("builds valid events and ids that ERP accepts", () => {
    expect(buildDepartmentEvent(id("department.upserted"), { code: "SALES", name_en: "Sales", parent_code: "OPS" })).toMatchObject({ type: "department.upserted", code: "SALES", parent_code: "OPS" })
    expect(buildBankAccountEvent(id("bank_account.upserted"), { code: "BBK1", account_name: "Main", bank_name: "BBK", iban: "bh67 bmag 0000 1299 1234 56", is_default: true })).toMatchObject({ iban: "BH67BMAG00001299123456" })
    expect(buildVatCloseEvent(id("vat.period_closed"), { period_start: "2026-10-01", period_end: "2026-12-31", return_reference: "VAT-Q4" })).toMatchObject({ period_end: "2026-12-31" })
  })
  it("statement lines need exactly one of deposit or withdrawal, positive, at most 3 decimals", () => {
    const ok = buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: [{ date: "2026-12-01", deposit: "10.500" }, { date: "2026-12-02", withdrawal: 3, reference: "R1" }] })
    expect((ok as any).lines).toEqual([{ date: "2026-12-01", deposit: 10.5 }, { date: "2026-12-02", reference: "R1", withdrawal: 3 }])
    expect(() => buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: [{ date: "2026-12-01", deposit: "1", withdrawal: "1" }] })).toThrow(/exactly one/)
    expect(() => buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: [{ date: "2026-12-01" }] })).toThrow(/exactly one/)
    expect(() => buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: [{ date: "2026-12-01", deposit: "1.2345" }] })).toThrow()
    expect(() => buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: [] })).toThrow(/1 to 500/)
    expect(() => buildStatementEvent(id("bank.statement_imported"), { bank_account_code: "BBK1", lines: Array.from({ length: 501 }, () => ({ date: "2026-12-01", deposit: "1" })) })).toThrow(/1 to 500/)
  })
  it("refuses bad codes, parents, periods and unknown fields", () => {
    expect(() => buildDepartmentEvent(id("department.upserted"), { code: "bad code", name_en: "x" })).toThrow(/code/)
    expect(() => buildDepartmentEvent(id("department.upserted"), { code: "A", name_en: "x", parent_code: "A" })).toThrow(/parent_code/)
    expect(() => buildBankAccountEvent(id("bank_account.upserted"), { code: "B", account_name: "a", bank_name: "b", iban: "nope" })).toThrow(/iban/)
    expect(() => buildVatCloseEvent(id("vat.period_closed"), { period_start: "2026-12-31", period_end: "2026-10-01", return_reference: "R" })).toThrow(/period/)
    expect(() => buildVatCloseEvent(id("vat.period_closed"), { period_start: "2026-02-30", period_end: "2026-03-01", return_reference: "R" })).toThrow()
    expect(erpContractViolation({ type: "department.upserted", event_id: id("department.upserted"), code: "A", name_en: "x", extra: 1 })).toMatch(/unknown field/)
  })
})
