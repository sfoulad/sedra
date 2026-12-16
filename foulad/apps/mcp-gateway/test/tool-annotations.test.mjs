/** Every Sedra MCP tool (current and future) gets compliant annotations. Offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { toMcpTool, isDestructive, isOpenWorld } from "../src/tools.ts"

const cap = (name, action, extra = {}) => ({ name, title: name, description: "d", action, scope: "catalog:read", min_role: "viewer", tenant_scoped: true, requires_approval: action === "sensitive", requires_idempotency_key: action !== "read", supports_dry_run: action !== "read", returns_untrusted_content: false, input_schema: { type: "object", properties: {} }, usable: true, ...extra })

test("reads are read-only and never destructive", () => {
  const t = toMcpTool(cap("catalog.products.search", "read"))
  assert.equal(t.annotations.readOnlyHint, true)
  assert.equal(t.annotations.destructiveHint, false)
  assert.ok(t.title && t.annotations.title)
})
test("deleting, cancelling, refunding, publishing, unpublishing and sensitive actions are destructive", () => {
  for (const n of ["catalog.products.delete", "orders.cancel_request", "orders.refund", "website.publish", "participation.listings.unpublish", "website.rollback", "inventory.levels.set", "inventory.levels.bulk_set", "bookings.cancel"]) assert.equal(isDestructive({ name: n, action: "write" }), true, n)
  assert.equal(isDestructive({ name: "payments.record", action: "sensitive" }), true)
})
test("additive creates and draft edits are not destructive", () => {
  for (const n of ["catalog.products.create", "website.update_draft", "media.upload_url.create", "customers.notes.update"]) assert.equal(isDestructive({ name: n, action: "write" }), false, n)
})
test("explicit Core flags win; URL imports are open-world", () => {
  assert.equal(isDestructive({ name: "x.create", action: "write", destructive: true }), true)
  assert.equal(isOpenWorld({ name: "media.import_url" }), true)
  assert.equal(isOpenWorld({ name: "catalog.products.search" }), false)
})
test("names are at most 64 characters and match the MCP pattern", () => {
  const t = toMcpTool(cap("a.b_c", "read"))
  assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/)
})
