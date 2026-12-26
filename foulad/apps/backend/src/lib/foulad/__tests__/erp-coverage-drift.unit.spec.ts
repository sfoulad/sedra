// Drift guard between the ERP (committed snapshot), the coverage matrix and the Core code allowlists. Read-only: no ERP call, no network.
jest.mock("../plans", () => ({ resolvePlan: async () => null }))
jest.mock("../erp/emit", () => ({ rebuildUnbuilt: jest.fn() }))
jest.mock("../erp/provision", () => ({ requestProvisioningAgain: jest.fn() }))
jest.mock("../erp/setup", () => ({ erpSetupStatus: jest.fn() }))
import fs from "fs"
import path from "path"
import "../capabilities/accounting"
import { getCapability, describeCapability } from "../registry"
import { ERP_REPORTS } from "../erp/client"
import { FINANCE_REPORTS } from "../erp/finance-reports"
import { ERP_EVENT_TYPES } from "../erp/events"
import { PURCHASING_EVENT_TYPES } from "../erp/purchasing"
import { QUOTATION_EVENT_TYPES } from "../erp/quotation-contract"
import { COVERAGE_STATES, findDrift, renderMatrix, type CodeAllowlists, type Matrix, type MatrixRow, type Snapshot } from "../erp/coverage-matrix"

const ROOT = path.resolve(__dirname, "../../../../../..")
const MATRIX = path.join(ROOT, "docs/erp-coverage-matrix.json")
const SNAPSHOT = path.join(ROOT, "docs/erp-coverage-snapshot.json")
const DOC = path.join(ROOT, "docs/erp-coverage-matrix.md")
const matrix: Matrix = JSON.parse(fs.readFileSync(MATRIX, "utf8"))
const snap: Snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8"))
const rowsOf = (kind: MatrixRow["kind"]) => matrix.rows.filter((r) => r.kind === kind)
const exposed = (rows: MatrixRow[], side: "core" | "apple" | "mcp") => rows.filter((r) => r[side].state === "exposed").map((r) => r.name).sort()
const sorted = (a: readonly string[]) => [...a].sort()
const CODE_EVENT_TYPES = [...new Set<string>([...ERP_EVENT_TYPES, ...PURCHASING_EVENT_TYPES, ...QUOTATION_EVENT_TYPES])]

describe("ERP snapshot", () => {
  it("is a committed snapshot with the ERP commit recorded", () => {
    expect(snap.source).toBe("sfoulad/sedra-erp")
    expect(snap.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(snap.reports.length).toBeGreaterThan(0)
    expect(new Set(snap.reports.map((r) => r.id)).size).toBe(snap.reports.length)
    expect(new Set(snap.event_types).size).toBe(snap.event_types.length)
  })
})

describe("matrix structure", () => {
  it("has unique ids and valid states, and every state but exposed explains itself", () => {
    expect(new Set(matrix.rows.map((r) => r.id)).size).toBe(matrix.rows.length)
    for (const r of matrix.rows) {
      expect(r.id).toBe(`${r.kind === "workflow" || r.kind === "setting" ? "event" : r.kind}.${r.name}`)
      for (const side of ["core", "apple", "mcp"] as const) {
        expect(COVERAGE_STATES).toContain(r[side].state)
        if (r[side].state === "exposed") expect(r[side].via).toBeTruthy()
        else expect(`${r.id} ${side}: ${r[side].reason ?? ""}`).toMatch(/: .{8,}/)
      }
      for (const f of ["approval", "deployment", "e2e", "activation"] as const) expect(`${r.id} ${f}`).toBeTruthy(), expect(r[f].length).toBeGreaterThan(0)
    }
  })
  it("no emojis", () => {
    expect(fs.readFileSync(MATRIX, "utf8")).not.toMatch(/\p{Extended_Pictographic}/u)
  })
  it("docs/erp-coverage-matrix.md equals the generator output (no hand edits)", () => {
    const out = renderMatrix(matrix, snap)
    if (process.env.UPDATE_ERP_COVERAGE === "1") fs.writeFileSync(DOC, out)
    expect(fs.readFileSync(DOC, "utf8")).toBe(out)
  })
})

describe("(a) every ERP report is classified for Core, Apple and MCP", () => {
  it("each report id in the snapshot has a row whose Core, Apple and MCP cells are classified (not unverified)", () => {
    const rows = new Map(rowsOf("report").map((r) => [r.name, r]))
    for (const rep of snap.reports) {
      const row = rows.get(rep.id)
      expect(`${rep.id}: ${row ? "row" : "no matrix row"}`).toBe(`${rep.id}: row`)
      for (const side of ["core", "apple", "mcp"] as const) expect(`${rep.id} ${side} ${row![side].state}`).not.toMatch(/ unverified$/)
      expect(row!.erp).toBe("implemented")
    }
    expect(sorted([...rows.keys()])).toEqual(sorted(snap.reports.map((r) => r.id)))
  })
})

describe("(b) the matrix agrees with the code allowlists", () => {
  it("Core-exposed reports are exactly FINANCE_REPORTS; every report Core can ask the ERP for is in the snapshot", () => {
    const reports = rowsOf("report")
    expect(exposed(reports, "core")).toEqual(sorted(FINANCE_REPORTS))
    const inSnapshot = new Set(snap.reports.map((r) => r.id))
    for (const r of ERP_REPORTS) expect(`${r} ${inSnapshot.has(r)}`).toBe(`${r} true`)
    const askable = new Set<string>(ERP_REPORTS)
    for (const r of reports.filter((x) => x.core.state === "internal-only")) expect(`${r.name} ${askable.has(r.name)}`).toBe(`${r.name} true`)
    for (const r of reports.filter((x) => x.core.state === "not_integrated")) expect(`${r.name} ${askable.has(r.name)}`).toBe(`${r.name} false`)
  })
  it("MCP-exposed reports are exactly the report enum of the finance.erp_report tool", () => {
    const d: any = describeCapability(getCapability("finance.erp_report") as any)
    expect(exposed(rowsOf("report"), "mcp")).toEqual(sorted(d.input_schema.properties.report.enum))
    expect(d.human_only).toBeFalsy()
  })
  it("Apple never exposes a report Core does not offer, and the Apple list is the 22 original ids", () => {
    const core = new Set(exposed(rowsOf("report"), "core"))
    const apple = exposed(rowsOf("report"), "apple")
    for (const r of apple) expect(core.has(r)).toBe(true)
    expect(apple).toHaveLength(22)
  })
  it("the event types the Core emitters know are exactly the event rows Core marks exposed", () => {
    const eventRows = [...rowsOf("workflow"), ...rowsOf("setting")]
    expect(exposed(eventRows, "core")).toEqual(sorted(CODE_EVENT_TYPES))
  })
  it("a type the ERP registers but Core does not send is not exposed, and a Core type the snapshot lacks is marked not_in_snapshot", () => {
    const inSnap = new Set(snap.event_types), code = new Set(CODE_EVENT_TYPES)
    for (const r of [...rowsOf("workflow"), ...rowsOf("setting")]) {
      expect(`${r.name} ${r.erp}`).toBe(`${r.name} ${inSnap.has(r.name) ? "implemented" : "not_in_snapshot"}`)
      if (!code.has(r.name)) expect(`${r.name} ${r.core.state}`).not.toMatch(/ exposed$/)
    }
  })
})

describe("(c) a new merchant-facing ERP capability needs an assessment row", () => {
  it("every event type and HTTP method in the snapshot, and every event type in Core code, has a row", () => {
    const names = new Set(matrix.rows.map((r) => r.id))
    for (const t of snap.event_types) expect(`${t} ${names.has(`event.${t}`)}`).toBe(`${t} true`)
    for (const m of snap.http_methods) expect(`${m} ${names.has(`method.${m}`)}`).toBe(`${m} true`)
    for (const t of CODE_EVENT_TYPES) expect(`${t} ${names.has(`event.${t}`)}`).toBe(`${t} true`)
  })
  it("no row describes something that neither the snapshot nor Core code has (no stale rows)", () => {
    const code = new Set(CODE_EVENT_TYPES), evs = new Set(snap.event_types), reps = new Set(snap.reports.map((r) => r.id)), ms = new Set(snap.http_methods)
    for (const r of matrix.rows) {
      const ok = r.kind === "report" ? reps.has(r.name) : r.kind === "method" ? ms.has(r.name) : evs.has(r.name) || code.has(r.name)
      expect(`${r.id} ${ok}`).toBe(`${r.id} true`)
    }
  })
  it("workflow and setting rows partition the event types (14 settings events)", () => {
    expect(rowsOf("setting")).toHaveLength(14)
    const all = [...rowsOf("workflow"), ...rowsOf("setting")].map((r) => r.name)
    expect(new Set(all).size).toBe(all.length)
  })
})

describe("findDrift (the rules as one function) passes today and fails on each kind of drift", () => {
  const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))
  const enumOf = (): string[] => (describeCapability(getCapability("finance.erp_report") as any) as any).input_schema.properties.report.enum
  const code = (): CodeAllowlists => ({ financeReports: FINANCE_REPORTS, erpReports: ERP_REPORTS, mcpReports: enumOf(), eventTypes: CODE_EVENT_TYPES })
  it("no drift in the committed matrix", () => { expect(findDrift(matrix, snap, code())).toEqual([]) })
  it("(a) a report the ERP registers without a classified row", () => {
    const s = clone(snap); s.reports.push({ id: "brand_new_report", module: "x", from_required: false, filters: [] })
    expect(findDrift(matrix, s, code())).toContain("report brand_new_report: no matrix row")
    const m = clone(matrix); m.rows.find((r) => r.id === "report.chart_of_accounts")!.apple = { state: "unverified", reason: "not checked yet" }
    expect(findDrift(m, snap, code())).toContain("report chart_of_accounts: apple is not classified")
  })
  it("(b) the code offers a report or an event the matrix does not say, and the matrix claims one the code lacks", () => {
    const c = code(); c.financeReports = [...c.financeReports, "readiness"]
    expect(findDrift(matrix, snap, c).join("|")).toContain("report readiness: FINANCE_REPORTS offers it")
    const c2 = code(); c2.mcpReports = c2.mcpReports.filter((x) => x !== "warehouses")
    expect(findDrift(matrix, snap, c2).join("|")).toContain("report warehouses: matrix says MCP exposes it")
    const c3 = code(); c3.eventTypes = [...c3.eventTypes, "funding_account.upserted"]
    expect(findDrift(matrix, snap, c3).join("|")).toContain("event funding_account.upserted: the emitters know it")
    const m = clone(matrix); m.rows.find((r) => r.id === "report.inventory_reconciliation")!.core = { state: "exposed", via: "finance.erp_report" }
    expect(findDrift(m, snap, code()).join("|")).toContain("report inventory_reconciliation: matrix says Core exposes it")
  })
  it("(c) a new ERP event type or method, or a Core event type, without an assessment row", () => {
    const s = clone(snap); s.event_types.push("order.exchanged"); s.http_methods.push("refund_status")
    const found = findDrift(matrix, s, code())
    expect(found).toContain("event order.exchanged: no matrix row")
    expect(found).toContain("method refund_status: no matrix row")
    const c = code(); c.eventTypes = [...c.eventTypes, "loyalty.accrued"]
    expect(findDrift(matrix, snap, c)).toContain("event loyalty.accrued: no matrix row")
  })
})
