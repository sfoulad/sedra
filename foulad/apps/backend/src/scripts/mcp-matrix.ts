import fs from "fs"
import path from "path"
import { loadCoverageSuites, renderMcpCoverage } from "../lib/foulad/mcp-coverage-doc"

/**
 * Generates foulad/docs/mcp-coverage.md: the merchant capability coverage matrix (Sedra app, API, MCP, roles,
 * permissions, approvals, limitations, tests) from the live registry. Run: npx medusa exec ./src/scripts/mcp-matrix.ts
 */
export default async function () {
  const root = path.resolve(__dirname, "../../../..")
  const suites = loadCoverageSuites(root)
  const md = renderMcpCoverage(suites)
  fs.writeFileSync(path.join(root, "docs/mcp-coverage.md"), md)
  console.log(`[mcp-matrix] matrix written to docs/mcp-coverage.md`)
}
