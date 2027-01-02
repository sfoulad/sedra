jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { describeCapability, listCapabilities } from "../registry"

/**
 * The MCP gateway owns four argument names (tenant, idempotency_key, dry_run, reason): toInvokeBody takes them out of the
 * tool arguments and sends them as request-level fields. A capability input key with one of these names would therefore
 * never arrive as input over MCP.
 *
 * Such a key must be declared: either offered over MCP under an alias (inputAliases, renamed back by the pipeline before
 * validation) or carried by the gateway's own argument of the same name (gatewayInputs). Nothing is allowed to collide
 * silently, and the list of exceptions is empty: a new capability that declares a reserved key without one fails here.
 */
const RESERVED = ["tenant", "idempotency_key", "dry_run", "reason"]
const KNOWN: string[] = []

const offered = () => (listCapabilities() as any[]).filter((c) => !c.humanOnly && !c.platformOnly)

describe("MCP reserved argument names", () => {
  it("no capability offered over MCP declares an input key the gateway reserves without an alias or a gateway-carried declaration", () => {
    const found = offered()
      .flatMap((c) => {
        const d: any = describeCapability(c)
        const covered = new Set<string>([...Object.values<string>(c.inputAliases ?? {}), ...(c.gatewayInputs ?? [])])
        return Object.keys(d.input_schema?.properties ?? {}).filter((k) => RESERVED.includes(k) && !covered.has(k)).map((k) => `${c.name}:${k}`)
      })
      .sort()
    expect(found).toEqual(KNOWN)
  })

  it("every declared alias is a valid, unreserved name for a key the capability really has, and every gateway-carried key is reserved", () => {
    for (const c of listCapabilities() as any[]) {
      const props = Object.keys((describeCapability(c).input_schema as any)?.properties ?? {})
      const targets = Object.values<string>(c.inputAliases ?? {})
      expect([c.name, new Set(targets).size]).toEqual([c.name, targets.length])
      for (const [alias, key] of Object.entries<string>(c.inputAliases ?? {})) {
        expect([c.name, alias, /^[a-zA-Z0-9_-]{1,64}$/.test(alias)]).toEqual([c.name, alias, true])
        expect([c.name, alias, RESERVED.includes(alias)]).toEqual([c.name, alias, false])
        expect([c.name, alias, props.includes(alias)]).toEqual([c.name, alias, false])
        expect([c.name, key, props.includes(key)]).toEqual([c.name, key, true])
      }
      for (const k of c.gatewayInputs ?? []) {
        expect([c.name, k, RESERVED.includes(k)]).toEqual([c.name, k, true])
        expect([c.name, k, props.includes(k)]).toEqual([c.name, k, true])
      }
    }
  })

  it("accounting.reconcile_held_refund keeps its reason under a name the gateway does not take", () => {
    const props = Object.keys((describeCapability((listCapabilities() as any[]).find((c) => c.name === "accounting.reconcile_held_refund")).input_schema as any).properties)
    expect(props).toContain("reconciliation_reason")
    expect(props).not.toContain("reason")
  })
})
