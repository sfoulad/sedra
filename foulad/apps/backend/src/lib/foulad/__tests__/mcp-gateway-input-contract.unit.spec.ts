jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import path from "path"
import { listCapabilities } from "../capabilities"
import { describeCapability, resolveInputAliases } from "../registry"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { mcpCapabilities, toMcpTool, toInvokeBody } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Contract between what the MCP gateway offers and what Core's strict input schemas accept, for every capability offered
 * over MCP, built from the real registry and the gateway's own toMcpTool / toInvokeBody:
 *  (i)   no input key collides with an argument the gateway keeps for itself unless it is mapped (alias or gateway-carried);
 *  (ii)  every key Core requires can be reached from the tool's input schema, and arrives under that key after the
 *        gateway's argument handling and Core's alias resolution;
 *  (iii) the tool's properties, minus the gateway's own, are exactly Core's properties after the mapping, so the backend
 *        never meets a property its strict schema rejects.
 */
const GATEWAY_OWN = ["tenant", "idempotency_key", "dry_run", "reason"]
const offered = (listCapabilities() as any[])
  .map((cap) => ({ cap, d: { ...describeCapability(cap), usable: true } as any }))
  .filter(({ d }) => mcpCapabilities([d]).length === 1)

const gatewayAdded = (d: any) => new Set<string>([...(d.tenant_scoped ? ["tenant"] : []), ...(d.requires_idempotency_key ? ["idempotency_key", "dry_run"] : []), ...(d.requires_approval ? ["reason"] : [])])
const aliasOf = (d: any, key: string) => Object.entries<string>(d.input_aliases ?? {}).find(([, k]) => k === key)?.[0] ?? key

describe("MCP gateway inputs and Core input schemas", () => {
  it("covers every capability offered over MCP", () => {
    expect(offered.length).toBeGreaterThan(300)
  })

  it("(i) no capability input key collides with a gateway argument unless it is mapped", () => {
    const collisions = offered.flatMap(({ d }) => {
      const mapped = new Set<string>([...Object.values<string>(d.input_aliases ?? {}), ...(d.gateway_inputs ?? [])])
      return Object.keys(d.input_schema?.properties ?? {}).filter((k) => GATEWAY_OWN.includes(k) && !mapped.has(k)).map((k) => `${d.name}:${k}`)
    })
    expect(collisions).toEqual([])
  })

  it("(ii) every required Core input key is reachable from the tool and arrives under its own name", () => {
    const problems: string[] = []
    for (const { cap, d } of offered) {
      const tool: any = toMcpTool(d)
      const required: string[] = d.input_schema?.required ?? []
      const args: Record<string, unknown> = { idempotency_key: "idem-12345678", tenant: "shop-a" }
      for (const key of required) {
        const prop = aliasOf(d, key)
        if (!tool.inputSchema.properties[prop]) problems.push(`${d.name}: required ${key} is not offered as ${prop}`)
        else if (!tool.inputSchema.required?.includes(prop)) problems.push(`${d.name}: required ${key} is not required as ${prop}`)
        args[prop] = `marker-${key}`
      }
      const body = toInvokeBody(d, args, null)
      const { input } = resolveInputAliases(cap, body.input)
      for (const key of required) if ((input as any)?.[key] !== `marker-${key}`) problems.push(`${d.name}: required ${key} does not arrive as input.${key}`)
    }
    expect(problems).toEqual([])
  })

  it("(iii) the tool's own properties are exactly Core's properties after the mapping", () => {
    const problems: string[] = []
    for (const { cap, d } of offered) {
      const tool: any = toMcpTool(d)
      const added = gatewayAdded(d)
      const carried = new Set<string>(d.gateway_inputs ?? [])
      const expected = Object.keys(d.input_schema?.properties ?? {}).filter((k) => !carried.has(k)).map((k) => aliasOf(d, k)).sort()
      const offeredOwn = Object.keys(tool.inputSchema.properties).filter((k) => !added.has(k) || expected.includes(k)).sort()
      if (JSON.stringify(offeredOwn) !== JSON.stringify(expected)) problems.push(`${d.name}: tool ${offeredOwn.join(",")} vs core ${expected.join(",")}`)
      // What the tool offers, sent in full, reaches Core as input without anything taken out except the gateway's own arguments.
      const args: Record<string, unknown> = Object.fromEntries(Object.keys(tool.inputSchema.properties).map((k) => [k, k === "dry_run" ? false : `v-${k}`]))
      const body = toInvokeBody(d, args, null)
      const arriving = Object.keys(resolveInputAliases(cap, body.input).input as object).sort()
      const coreKeys = Object.keys(d.input_schema?.properties ?? {}).filter((k) => !carried.has(k)).sort()
      if (JSON.stringify(arriving) !== JSON.stringify(coreKeys)) problems.push(`${d.name}: arrives ${arriving.join(",")} vs core ${coreKeys.join(",")}`)
    }
    expect(problems).toEqual([])
  })

  it("the request-level reason is never copied into input, and the record's reason is never copied into the request reason", () => {
    for (const { d } of offered.filter(({ d }) => d.input_aliases)) {
      const [alias] = Object.keys(d.input_aliases)
      const withBoth = toInvokeBody(d, { [alias]: "record-reason", reason: "request-reason", idempotency_key: "idem-12345678" }, null)
      expect([d.name, withBoth.input[alias], withBoth.input.reason, withBoth.reason]).toEqual([d.name, "record-reason", undefined, "request-reason"])
      const onlyRecord = toInvokeBody(d, { [alias]: "record-reason", idempotency_key: "idem-12345678" }, null)
      expect([d.name, onlyRecord.reason]).toEqual([d.name, undefined])
    }
  })
})
