/**
 * Gateway exposure of the capability classes behind docs/mcp-coverage.md rows added 2026-12-16 (proposals, approval on
 * AI, direct writes, reads). Core-shaped descriptors (describeCapability), offline and pure. The Core side (scope, role,
 * permission, approval, dry run) is verified in backend src/lib/foulad/__tests__/mcp-coverage-capabilities.unit.spec.ts.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mcpCapabilities, toInvokeBody, toMcpTool, toToolResult, toolName } from "../src/tools.ts"

const IDEM = "idem-12345678"

const d = (name, extra = {}) => ({
  name, title: name, description: "Factual description of the capability.", action: "write", scope: "orders:write", min_role: "viewer", tenant_scoped: true,
  vendor_aware: false, human_only: false, platform_only: false, requires_approval: false, requires_idempotency_key: true, supports_dry_run: true,
  returns_untrusted_content: false, usable: true, input_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] }, ...extra,
})
const proposal = (n) => d(n, { requires_approval: true, approval_executes_as: "approver", permission: "banking.manage" })
const read = (n) => d(n, { action: "read", scope: "reports:read", min_role: "manager", requires_idempotency_key: false, supports_dry_run: false, returns_untrusted_content: true })

const PROPOSALS = ["accounting.setup_configure", "accounting.opening_balances.capture", "finance.assets.acquire", "finance.bank_accounts.upsert", "finance.bank_statements.import", "finance.budgets.set", "finance.cost_centers.upsert", "finance.departments.upsert", "finance.opening_receivables.import", "finance.vat.close_period", "finance.vat.record_payment"]
const READS = ["accounting.opening_balances.list", "finance.invoices.list", "finance.invoices.get", "finance.invoices.document_link", "finance.quotations.list", "finance.quotations.get", "finance.quotations.pdf", "media.library.search", "media.library.get"]
const DIRECT = ["finance.quotations.save", "finance.quotations.lost", "finance.quotations.convert"]

test("every row's tool name is the capability name with dots replaced and fits the MCP pattern", () => {
  for (const n of [...PROPOSALS, ...READS, ...DIRECT, "finance.quotations.send"]) {
    assert.match(toolName(n), /^[a-zA-Z0-9_-]{1,64}$/)
    assert.equal(toolName(n), n.replace(/\./g, "_"))
  }
})

test("proposals: stated as proposal only, need an idempotency key, support dry run and a reason", () => {
  for (const n of PROPOSALS) {
    const t = toMcpTool(proposal(n))
    assert.match(t.description, /Proposal only: nothing is recorded\. A person reviews and approves it in the Sedra app/)
    assert.ok(t.inputSchema.required.includes("idempotency_key"), n)
    assert.ok(t.inputSchema.properties.dry_run && t.inputSchema.properties.reason && t.inputSchema.properties.tenant, n)
    assert.equal(t.annotations.readOnlyHint, false)
    assert.equal(t.inputSchema.additionalProperties, false)
  }
})

test("quotation send: the call only creates an approval request; direct writes carry no approval note", () => {
  const send = toMcpTool(d("finance.quotations.send", { requires_approval: false }))
  // Core marks partial approval (apiClientApproval) in the pipeline, not in the descriptor: the tool is a write with dry_run and a key.
  assert.ok(send.inputSchema.required.includes("idempotency_key"))
  // Core answers an assistant's send with pending_approval (202): the tool result is a success that says nothing was sent yet.
  const pending = toToolResult({ ok: true, status: "pending_approval", capability: "finance.quotations.send", approval_id: "apr_1", data: { message: "A human with manager or owner role must approve this in the Sedra app before it runs." } }, false)
  assert.equal(pending.isError, false)
  assert.equal(pending.structuredContent.status, "pending_approval")
  assert.equal(pending.structuredContent.approval_id, "apr_1")
  assert.match(pending.content[0].text, /"status":"pending_approval"/)
  for (const n of DIRECT) assert.doesNotMatch(toMcpTool(d(n)).description, /Proposal only|approval request/)
})

test("reads are read-only, need no key and expose no write fields", () => {
  for (const n of READS) {
    const t = toMcpTool(read(n))
    assert.equal(t.annotations.readOnlyHint, true)
    assert.equal(t.annotations.destructiveHint, false)
    assert.ok(!t.inputSchema.properties.idempotency_key && !t.inputSchema.properties.dry_run, n)
  }
})

test("nothing human-only, platform-only or unusable for the credential is offered", () => {
  const caps = [...PROPOSALS.map(proposal), d("x.human", { human_only: true }), d("x.platform", { platform_only: true }), d("x.unusable", { usable: false }), read("media.library.get")]
  assert.deepEqual(mcpCapabilities(caps).map((c) => c.name).sort(), [...PROPOSALS, "media.library.get"].sort())
})

test("the invoke body carries the tenant, key, dry run and reason and keeps them out of the input", () => {
  const b = toInvokeBody(proposal("finance.budgets.set"), { code: "x", tenant: "shop", idempotency_key: IDEM, dry_run: true, reason: "month end" }, null)
  assert.deepEqual(b, { tenant: "shop", input: { code: "x" }, idempotency_key: IDEM, dry_run: true, reason: "month end" })
})
