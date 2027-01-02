jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import path from "path"
import { listCapabilities } from "../capabilities"
import { describeCapability } from "../registry"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { mcpCapabilities, toMcpTool } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Tool definitions as the connector clients (ChatGPT apps and connectors, Claude custom connectors) accept them, as far as
 * the repository encodes it: object-typed input, tool names and property names within the common character set and length,
 * a JSON Schema subset without top-level combinators or unresolved references, and descriptions within the length budget
 * (mcp-tools-drift keeps the same 2100). Runs the gateway's own toMcpTool over the real registry. It does not replace a
 * check with the real clients.
 */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/
const PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const DESCRIPTION_BUDGET = 2100
const SUPPORTED = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "description", "title", "default", "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minItems", "maxItems", "uniqueItems", "anyOf", "oneOf", "allOf", "propertyNames"])
const FORBIDDEN_AT_ROOT = ["anyOf", "oneOf", "allOf", "not", "enum", "$ref"]

const tools = (listCapabilities() as any[])
  .map((c) => ({ ...describeCapability(c), usable: true }) as any)
  .filter((d) => mcpCapabilities([d]).length === 1)
  .map((d) => ({ d, t: toMcpTool(d) as any }))

describe("tool definitions fit the connector clients' constraints", () => {
  it("every tool has a valid unique name, an object-typed input and a bounded description", () => {
    const seen = new Set<string>()
    for (const { t } of tools) {
      expect([t.name, TOOL_NAME.test(t.name)]).toEqual([t.name, true])
      expect(seen.has(t.name)).toBe(false)
      seen.add(t.name)
      expect([t.name, t.inputSchema.type]).toEqual([t.name, "object"])
      expect([t.name, t.description.length <= DESCRIPTION_BUDGET]).toEqual([t.name, true])
      expect([t.name, typeof t.title === "string" && t.title.length > 0]).toEqual([t.name, true])
      expect(t.outputSchema?.type).toBe("object")
    }
  })

  it("input schemas use property names and keywords every client accepts, with no combinator at the top", () => {
    const problems: string[] = []
    const walk = (n: any, where: string) => {
      if (!n || typeof n !== "object") return
      if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${where}[${i}]`))
      for (const [k, v] of Object.entries<any>(n)) {
        if (k === "properties") {
          for (const [pk, pv] of Object.entries<any>(v)) {
            if (!PROPERTY_NAME.test(pk)) problems.push(`${where}.${pk}: property name`)
            walk(pv, `${where}.${pk}`)
          }
        } else if (k === "default" || k === "enum" || k === "const" || k === "required" || k === "description" || k === "title" || k === "pattern" || k === "format") {
          continue
        } else {
          if (!SUPPORTED.has(k)) problems.push(`${where}: keyword ${k}`)
          walk(v, `${where}`)
        }
      }
    }
    for (const { t } of tools) {
      for (const k of FORBIDDEN_AT_ROOT) if (k in t.inputSchema) problems.push(`${t.name}: ${k} at the top`)
      expect(t.inputSchema.additionalProperties).toBe(false)
      walk(t.inputSchema, t.name)
    }
    expect(problems).toEqual([])
  })

  it("every property the tool lists is declared in required only if it exists, and the offered aliases are valid names", () => {
    for (const { d, t } of tools) {
      for (const k of t.inputSchema.required ?? []) expect([t.name, k, k in t.inputSchema.properties]).toEqual([t.name, k, true])
      for (const alias of Object.keys(d.input_aliases ?? {})) {
        expect([t.name, alias, PROPERTY_NAME.test(alias), alias in t.inputSchema.properties]).toEqual([t.name, alias, true, true])
      }
    }
  })

  it("annotations are present on every tool (ChatGPT review reads them)", () => {
    for (const { t } of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect([t.name, k, typeof t.annotations[k]]).toEqual([t.name, k, "boolean"])
  })
})
