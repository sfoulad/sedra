/**
 * Capability inputs whose key has the name of a gateway argument (reason, dry_run): the tool offers the alias Core declares,
 * the alias reaches Core inside input, and the request-level reason stays a separate field. Offline, pure.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { toMcpTool, toInvokeBody } from "../src/tools.ts"

const reasonSchema = { type: "string", minLength: 3, maxLength: 500 }
const gated = (extra = {}) => ({
  name: "orders.cancel", title: "Cancel an order", description: "Cancels an order.", action: "write", scope: "orders:write", min_role: "manager",
  tenant_scoped: true, requires_approval: true, requires_idempotency_key: true, supports_dry_run: true, dry_run_preview: true, returns_untrusted_content: false,
  input_schema: { type: "object", properties: { order_id: { type: "string" }, reason: reasonSchema }, required: ["order_id", "reason"], additionalProperties: false },
  input_aliases: { cancellation_reason: "reason" }, usable: true, ...extra,
})

test("the tool offers the alias in place of the key, with the same limits and required-ness", () => {
  const t = toMcpTool(gated())
  assert.deepEqual(t.inputSchema.properties.cancellation_reason, { ...reasonSchema, description: t.inputSchema.properties.cancellation_reason.description })
  assert.ok(t.inputSchema.required.includes("cancellation_reason"))
  assert.ok(!t.inputSchema.required.includes("reason"), "the gateway's own reason is never required")
})

test("the gateway's reason stays the approver's reason and says where the reason for the record goes", () => {
  const t = toMcpTool(gated())
  assert.equal(t.inputSchema.properties.reason.maxLength, 500)
  assert.match(t.inputSchema.properties.reason.description, /shown to the human approver/)
  assert.match(t.inputSchema.properties.reason.description, /Not stored on the record: use cancellation_reason/)
})

test("the alias travels inside input and the request-level reason travels beside it, never into it", () => {
  const body = toInvokeBody(gated(), { order_id: "order_1", cancellation_reason: "Customer asked", reason: "Why the assistant proposes it", idempotency_key: "idem-12345678" }, "shop")
  assert.deepEqual(body.input, { order_id: "order_1", cancellation_reason: "Customer asked" })
  assert.equal(body.reason, "Why the assistant proposes it")
})

test("without an approval reason nothing is invented from the business reason", () => {
  const body = toInvokeBody(gated(), { order_id: "order_1", cancellation_reason: "Customer asked", idempotency_key: "idem-12345678" }, "shop")
  assert.equal(body.reason, undefined)
  assert.equal(body.input.reason, undefined)
})

test("an ungated capability with an optional reason offers only the alias (no gateway reason field)", () => {
  const t = toMcpTool(gated({ name: "bookings.exceptions.add", requires_approval: false, input_aliases: { exception_reason: "reason" }, input_schema: { type: "object", properties: { reason: { type: "string", maxLength: 200 } }, additionalProperties: false } }))
  assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ["dry_run", "exception_reason", "idempotency_key", "tenant"])
  assert.equal(t.inputSchema.properties.exception_reason.maxLength, 200)
})

test("a key the gateway carries itself (dry_run) is offered once, as the gateway's argument", () => {
  const t = toMcpTool(gated({ name: "finance.opening_receivables.import", requires_approval: false, gateway_inputs: ["dry_run"], input_aliases: undefined, input_schema: { type: "object", properties: { dry_run: { type: "boolean" }, limit: { type: "integer" } }, additionalProperties: false } }))
  assert.match(t.inputSchema.properties.dry_run.description, /Preview the change/)
  assert.ok(t.inputSchema.properties.limit)
  const body = toInvokeBody(gated({ gateway_inputs: ["dry_run"] }), { dry_run: true, idempotency_key: "idem-12345678" }, "shop")
  assert.equal(body.dry_run, true)
  assert.deepEqual(body.input, {})
})

test("a capability without aliases is offered exactly as before", () => {
  const plain = gated({ input_aliases: undefined, input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } })
  const t = toMcpTool(plain)
  assert.deepEqual(t.inputSchema.properties.id, { type: "string" })
  assert.deepEqual(t.inputSchema.required.sort(), ["id", "idempotency_key"])
})
