jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import { COVERAGE_NOTES } from "../mcp-coverage"
import { getCapability } from "../registry"
import "../capabilities"
import { loadCoverageSuites, renderMcpCoverage } from "../mcp-coverage-doc"

/**
 * foulad/docs/mcp-coverage.md is generated and must never be edited by hand: it must equal the generator output.
 * To change a row, change the registry (`mcpExempt`, scope, role, approval class) or lib/foulad/mcp-coverage.ts and
 * regenerate with `UPDATE_MCP_COVERAGE=1 npx jest src/lib/foulad/__tests__/mcp-coverage-doc.unit.spec.ts`
 * (or `npx medusa exec ./src/scripts/mcp-matrix.ts`).
 */
const ROOT = path.resolve(__dirname, "../../../../../..")
const DOC = path.join(ROOT, "docs/mcp-coverage.md")
const suites = () => loadCoverageSuites(ROOT)

describe("mcp-coverage.md", () => {
  it("equals the generator output (no hand edits, no drift)", () => {
    const out = renderMcpCoverage(suites())
    if (process.env.UPDATE_MCP_COVERAGE === "1") fs.writeFileSync(DOC, out)
    expect(fs.readFileSync(DOC, "utf8")).toBe(out)
  })

  it("the generator is deterministic", () => {
    expect(renderMcpCoverage(suites())).toBe(renderMcpCoverage(suites()))
  })

  it("hand-written notes belong to registered capabilities", () => {
    expect(Object.keys(COVERAGE_NOTES).filter((n) => !getCapability(n))).toEqual([])
  })
})
