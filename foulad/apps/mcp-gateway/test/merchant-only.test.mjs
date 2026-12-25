/**
 * ADR 0015 (foulad/docs/adr/0015-mcp-merchant-only.md): Sedra MCP is merchant-only. Mandatory: any future MCP change
 * must keep these passing. Offline, pure.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mcpCapabilities, toMcpTool } from "../src/tools.ts"
import { refuseReadScopedWrites } from "../src/tool-hints.ts"

const cap = (name, extra = {}) => ({ name, title: name, description: "d", action: "read", scope: "catalog:read", min_role: "viewer", tenant_scoped: true, requires_approval: false, requires_idempotency_key: false, supports_dry_run: false, returns_untrusted_content: false, input_schema: { type: "object", properties: {} }, usable: true, ...extra })

test("platform-only capabilities are never listed, even if a Core marks them usable", () => {
  const listed = mcpCapabilities([cap("catalog.products.search"), cap("jobs.status", { platform_only: true, usable: true }), cap("jobs.status2", { platform_only: true, usable: false })]).map((c) => c.name)
  assert.deepEqual(listed, ["catalog.products.search"])
})

test("people-only and unusable capabilities are never listed", () => {
  const listed = mcpCapabilities([cap("team.members.list", { human_only: true, usable: true }), cap("website.preview_link", { usable: false }), cap("orders.list")]).map((c) => c.name)
  assert.deepEqual(listed, ["orders.list"])
})

test("a write that declares only a read scope is never listed, even if Core marks it usable (scope classes, defence in depth)", () => {
  const caps = refuseReadScopedWrites([cap("customers.kind.set", { action: "write", scope: "customers:read" }), cap("customers.kind.set2", { action: "write", scope: "customers:write" }), cap("customers.get")])
  assert.deepEqual(mcpCapabilities(caps).map((c) => c.name), ["customers.kind.set2", "customers.get"])
})

test("a missing usable flag is not usable (fail closed)", () => {
  assert.deepEqual(mcpCapabilities([cap("x", { usable: undefined })]), [])
})

test("the tool list does not depend on the client: no client, platform or user-agent input exists", () => {
  // mcpCapabilities and toMcpTool take only Core's descriptors; nothing about the MCP client can widen them.
  assert.equal(mcpCapabilities.length, 1)
  assert.equal(toMcpTool.length, 1)
})

test("the gateway lists through mcpCapabilities and never calls a platform-only capability", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  assert.match(src, /mcpCapabilities\(cat\.capabilities\)\.map\(toMcpTool\)/)
  assert.match(src, /toolName\(c\.name\) === name && !c\.platform_only/)
  // No Sedra app session token, admin path or merchant/platform context header is ever sent from the MCP tool path.
  const api = readFileSync(new URL("../src/foulad-api.ts", import.meta.url), "utf8")
  assert.doesNotMatch(api, /\/sedra\/app\/|\/admin\//)
  assert.doesNotMatch(api, /x-sedra-context/i)
  assert.doesNotMatch(src, /\/sedra\/app\/admin|\/admin\/foulad/)
})

test("consent calls to Core are sent in Merchant View (x-sedra-context: merchant)", () => {
  const src = readFileSync(new URL("../src/authorize.ts", import.meta.url), "utf8")
  assert.match(src, /path\.startsWith\("\/sedra\/app\/ai\/"\) \? \{ "x-sedra-context": "merchant" \}/)
})
