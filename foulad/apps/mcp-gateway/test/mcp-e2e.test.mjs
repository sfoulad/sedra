/**
 * MCP connectivity test with the official MCP SDK client.
 *   MCP_URL=http://localhost:8790/mcp SECRETS=../backend/.seed-secrets.json node --test test/mcp-e2e.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import crypto from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

const MCP_URL = process.env.MCP_URL || "http://localhost:8790/mcp"
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../backend/.seed-secrets.json", "utf8"))

async function connect(token) {
  const client = new Client({ name: "foulad-mcp-e2e", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { authorization: `Bearer ${token}` } } })
  await client.connect(transport)
  return client
}
const parse = (r) => r.structuredContent ?? JSON.parse(r.content[0].text.replace(/^SECURITY NOTICE[^\n]*\n\n/, ""))

test("rejects missing credential", async () => {
  const res = await fetch(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) })
  assert.equal(res.status, 401)
  assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/i)
})

test("OAuth discovery metadata is published", async () => {
  const origin = new URL(MCP_URL).origin
  const as = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()
  assert.ok(as.authorization_endpoint && as.token_endpoint && as.registration_endpoint)
  assert.ok(as.code_challenge_methods_supported.includes("S256"))
})

test("operator: discover, select business, manage product, query inventory, report", async () => {
  const c = await connect(S.api_clients.operator.token)
  const info = c.getServerVersion()
  assert.equal(info.name, "sedra")
  const { tools } = await c.listTools()
  const names = tools.map((t) => t.name)
  for (const n of ["tenants_list", "select_business", "catalog_products_create", "inventory_levels_list", "reports_sales_summary"]) assert.ok(names.includes(n), n)
  // The operator preset never includes payments:sensitive, so refunds are not offered to it at all.
  assert.ok(!names.includes("orders_refund"), "orders_refund must be hidden without payments:sensitive")
  assert.ok(tools.find((t) => t.name === "catalog_products_search").annotations.readOnlyHint)

  // QA fixtures: operator is manager of qa-shop and viewer of qa-market (permanent QA businesses only).
  const biz = parse(await c.callTool({ name: "tenants_list", arguments: {} }))
  assert.deepEqual(biz.data.map((b) => b.handle).sort(), ["qa-market", "qa-shop"])

  const sel = parse(await c.callTool({ name: "select_business", arguments: { tenant: "qa-shop" } }))
  assert.equal(sel.data.selected, "qa-shop")

  const key = `mcp-${crypto.randomBytes(6).toString("hex")}`
  const created = parse(await c.callTool({ name: "catalog_products_create", arguments: { title: `MCP Desk Lamp ${key}`, title_ar: "مصباح مكتب", status: "draft", variants: [{ title: "Default", price: 8.5, initial_stock: 4 }], idempotency_key: key } }))
  assert.equal(created.ok, true, JSON.stringify(created))

  const inv = await c.callTool({ name: "inventory_levels_list", arguments: { product_id: created.data.id } })
  assert.match(inv.content[0].text, /^SECURITY NOTICE/)
  assert.equal(parse(inv).data[0].stocked_quantity, 4)

  const rep = parse(await c.callTool({ name: "reports_sales_summary", arguments: {} }))
  assert.equal(rep.ok, true)
  await c.close()
})

test("unauthorized MCP operations are rejected", async () => {
  // QA fixtures: isolation_readonly is a read-only viewer of qa-sedra-app-1 only (local seed).
  const c = await connect(S.api_clients.isolation_readonly.token)
  const cross = await c.callTool({ name: "catalog_products_search", arguments: { tenant: "qa-shop" } })
  assert.equal(cross.isError, true)
  assert.equal(parse(cross).error.code, "tenant_forbidden")
  const write = await c.callTool({ name: "catalog_products_create", arguments: { tenant: "qa-sedra-app-1", title: "x", variants: [{ price: 1 }], idempotency_key: "mcp-ro-write-1" } })
  assert.equal(parse(write).error.code, "forbidden")
  const sel = parse(await c.callTool({ name: "select_business", arguments: { tenant: "qa-shop" } }))
  assert.equal(sel.ok, false)
  await c.close()
})

test("sensitive MCP operations only create approval requests; refunds stay approval-gated", async () => {
  // QA fixtures: finance is a manager of qa-shop and qa-sedra-app-1 with read scopes plus payments:sensitive.
  const c = await connect(S.api_clients.finance.token)
  const r = parse(await c.callTool({ name: "orders_list", arguments: { tenant: "qa-shop" } }))
  assert.equal(r.ok, true, JSON.stringify(r))
  const fake = parse(await c.callTool({ name: "catalog_products_delete", arguments: { tenant: "qa-shop", ids: ["prod_does_not_exist"], idempotency_key: `del-${Date.now()}` } }))
  assert.equal(fake.ok, false) // finance lacks catalog:write
  const { tools } = await c.listTools()
  const refund = tools.find((t) => t.name === "orders_refund")
  assert.ok(refund, "orders_refund is offered to a credential with payments:sensitive")
  assert.ok(refund.annotations.destructiveHint)
  const caps = JSON.parse((await c.readResource({ uri: "sedra://capabilities" })).contents[0].text)
  assert.equal(caps.find((x) => x.name === "orders.refund").requires_approval, true)
  // Nothing is refunded by the assistant: an unknown order is refused, and a real one would only become an approval.
  const res = parse(await c.callTool({ name: "orders_refund", arguments: { tenant: "qa-shop", order_id: "order_does_not_exist", idempotency_key: `refund-${Date.now()}` } }))
  assert.notEqual(res.status, "success", JSON.stringify(res))
  assert.ok(res.ok === false || res.status === "pending_approval", JSON.stringify(res))
  await c.close()
})
