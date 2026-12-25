import { isValidTenantRef } from "../tenant-ref"

describe("isValidTenantRef (MCP-SEC-12)", () => {
  it("accepts handles and ids", () => {
    for (const ok of ["my-store", "ten_01ABCDEF", "qa-shop"]) expect(isValidTenantRef(ok)).toBe(true)
  })
  it("refuses NUL bytes, control characters, arrays, objects, numbers, empty and oversized values", () => {
    for (const bad of ["a\u0000b", "a\nb", ["x"], { a: 1 }, 5, "", "x".repeat(129), null, undefined]) expect(isValidTenantRef(bad)).toBe(false)
  })
})
