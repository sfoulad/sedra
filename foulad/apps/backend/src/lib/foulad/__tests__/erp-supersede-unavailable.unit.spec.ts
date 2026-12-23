jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import { getCapability } from "../capabilities"
import { SUPERSEDE_BLOCKED_AVAILABLE } from "../erp/supersede"

/** accounting.supersede_blocked is not crash-safe yet (owner directive 2026-12-23): refused for every caller, whatever the environment says. */
describe("accounting.supersede_blocked is unavailable", () => {
  const cap = getCapability("accounting.supersede_blocked")!
  const input = { event_id: "ref_x:refunded", new_date: "2026-11-02", reason: "abc" }
  // Any touch of the database or a service would be a resolve: there must be none.
  const resolve = jest.fn(() => { throw new Error("nothing may be read or written") })
  const ctx = (channel: string) => ({ container: { resolve }, actor: { type: "user", id: "user_x", platformAdmin: true, memberships: { ten_a: "owner" }, scopes: "*" }, tenantId: "ten_a", vendorId: null, channel, requestId: "r1" }) as any
  const refusal = { code: "unavailable", details: { reason: "supersede_blocked_unavailable", retryable: false } }

  it("the switch is off and is a constant: no environment variable is read", () => {
    expect(SUPERSEDE_BLOCKED_AVAILABLE).toBe(false)
    const src = fs.readFileSync(path.join(__dirname, "../erp/supersede.ts"), "utf8")
    expect(src).toMatch(/export const SUPERSEDE_BLOCKED_AVAILABLE: boolean = false\n/)
  })

  it.each(["app", "mcp", "admin", "rest", "device", "workflow", "sedra_ai", "test"])("refuses execute, dry run and preview on channel %s without touching anything", async (channel) => {
    for (const run of [() => cap.handler(ctx(channel), input), () => cap.handler(ctx(channel), { ...input, dry_run: true }), () => cap.preview!(ctx(channel), input)]) {
      await expect((async () => run())()).rejects.toMatchObject(refusal)
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it("the capability is the only non-test caller of the correction", () => {
    const src = path.join(__dirname, "../../..")
    const users = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"))
      .filter((f) => /\bsupersedeBlockedEvent\s*\(/.test(fs.readFileSync(path.join(src, f), "utf8")))
      .sort()
    expect(users).toEqual(["lib/foulad/capabilities/accounting.ts", "lib/foulad/erp/supersede.ts"])
  })
})
