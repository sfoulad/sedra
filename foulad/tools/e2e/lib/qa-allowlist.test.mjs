// Offline: node --test lib/qa-allowlist.test.mjs (from foulad/tools/e2e)
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { PERMANENT_QA_BUSINESSES, QA_PARTNER, REAL_BUSINESSES, assertWritable, businessRefs, refusal } from "../qa-allowlist.mjs"

const PK = { pk_shop: "qa-shop", pk_market: "qa-market" }
const prod = { local: false, pkHandles: PK }
const local = { local: true, pkHandles: PK }

test("the permanent QA businesses are exactly qa-shop, qa-market and qa-sedra-app-1; noqat and arab-backup are real", () => {
  assert.deepEqual([...PERMANENT_QA_BUSINESSES], ["qa-shop", "qa-market", "qa-sedra-app-1"])
  assert.equal(QA_PARTNER, "qa-sedra-app-1")
  for (const h of ["noqat", "arab-backup", "midad-store", "foulad-market", "foulad-store"]) assert.ok(REAL_BUSINESSES.includes(h), h)
})

test("assertWritable hard-refuses every business that is not a permanent QA business", () => {
  for (const h of PERMANENT_QA_BUSINESSES) assert.doesNotThrow(() => assertWritable(h))
  for (const h of ["noqat", "arab-backup", "midad-store", "foulad-market", "foulad-store", "some-new-shop", "ten_01XYZ"]) assert.throws(() => assertWritable(h), /permanent QA/, h)
  assert.doesNotThrow(() => assertWritable("qa-suite-x", { created: new Set(["qa-suite-x"]) }))
})

test("business references come from the path, the body and the publishable key", () => {
  assert.deepEqual(businessRefs({ path: "/sedra/app/businesses/noqat/domains" }), ["noqat"])
  assert.deepEqual(businessRefs({ path: "/sedra/app/invoke/x", body: JSON.stringify({ tenant: "arab-backup", input: {} }) }), ["arab-backup"])
  assert.deepEqual(businessRefs({ path: "/sedra/app/admin/billing/invoices", body: { tenant_id: "noqat" } }), ["noqat"])
  assert.deepEqual(businessRefs({ path: "/store/carts", pk: "pk_shop" }, PK), ["qa-shop"])
  // Nested tenants[] (credential issuance) and MCP JSON-RPC params.
  assert.deepEqual(businessRefs({ path: "/sedra/app/admin/api-clients", body: { tenants: [{ tenant: "qa-shop", role: "manager" }, { tenant: "noqat", role: "viewer" }] } }), ["qa-shop", "noqat"])
  assert.deepEqual(businessRefs({ path: "/", body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "catalog_products_create", arguments: { tenant: "arab-backup" } } }) }), ["arab-backup"])
  assert.ok(refusal({ method: "POST", path: "/sedra/app/admin/api-clients", body: { tenants: [{ tenant: "qa-shop" }, { tenant: "midad-store" }] }, authorized: true }, prod))
  assert.match(businessRefs({ path: "/store/carts", pk: "pk_other" }, PK)[0], /unknown publishable key/)
})

test("production: writes reach the permanent QA businesses only", () => {
  for (const h of PERMANENT_QA_BUSINESSES) assert.equal(refusal({ method: "POST", path: `/sedra/app/businesses/${h}/domains`, authorized: true }, prod), null, h)
  for (const h of ["noqat", "arab-backup", "midad-store", "foulad-market", "anything-else"]) {
    assert.ok(refusal({ method: "POST", path: `/sedra/app/businesses/${h}/domains`, authorized: true }, prod), h)
    assert.ok(refusal({ method: "POST", path: "/sedra/app/invoke/team.invitations.create", body: { tenant: h, input: {} }, authorized: true }, prod), h)
  }
  // A store write with a key that is not a permanent QA business's key (e.g. a real business's public key).
  assert.ok(refusal({ method: "POST", path: "/store/carts", pk: "pk_real" }, prod))
  assert.equal(refusal({ method: "POST", path: "/store/carts", pk: "pk_shop" }, prod), null)
  // A business this run created and registered.
  assert.equal(refusal({ method: "POST", path: "/sedra/app/businesses/ten_new/x", authorized: true }, { ...prod, created: new Set(["ten_new"]) }), null)
})

test("production: real businesses are public storefront GETs at most, never in a session", () => {
  assert.equal(refusal({ method: "GET", path: "/store/sedra/tenant", pk: "pk_real_public" }, prod), null) // public, no session
  assert.ok(refusal({ method: "GET", path: "/sedra/app/businesses/midad-store/website", authorized: true }, prod))
  assert.ok(refusal({ method: "GET", path: "/sedra/app/businesses/noqat/entitlements", authorized: true }, prod))
  // The reserved probe handle can never exist, so negative probes may name it.
  assert.equal(refusal({ method: "POST", path: "/sedra/agent/invoke/tenant.config.get", body: { tenant: "qa-isolation-probe" }, authorized: true }, prod), null)
})

test("local: noqat, arab-backup and foulad-store are refused even against the synthetic seed", () => {
  for (const h of ["noqat", "arab-backup", "foulad-store"]) {
    assert.ok(refusal({ method: "GET", path: `/sedra/app/businesses/${h}/x`, authorized: true }, local), h)
    assert.ok(refusal({ method: "POST", path: "/sedra/app/invoke/x", body: { tenant: h } }, local), h)
  }
  assert.equal(refusal({ method: "POST", path: "/sedra/app/admin/tenants/foulad-market", body: { test_business: true }, authorized: true }, local), null) // local negative probe
})

test("the fetch guard refuses before anything is sent", async () => {
  const sent = []
  globalThis.fetch = async (u, init) => { sent.push([u, init?.method]); return new Response("{}") }
  process.env.BASE_URL = "https://api.example.test"
  const { installWriteGuard } = await import("../qa-allowlist.mjs")
  installWriteGuard({ S: { tenants: { "qa-shop": { publishable_key: "pk_shop" } } } })
  await assert.rejects(fetch("https://api.example.test/sedra/app/businesses/noqat/domains", { method: "POST", headers: { authorization: "Bearer x" } }), /qa-allowlist refused/)
  await assert.rejects(fetch("https://api.example.test/sedra/app/invoke/x", { method: "POST", body: JSON.stringify({ tenant: "arab-backup" }) }), /qa-allowlist refused/)
  await fetch("https://api.example.test/sedra/app/businesses/qa-shop/domains", { method: "POST", headers: { authorization: "Bearer x" } })
  await fetch("https://elsewhere.example.test/sedra/app/businesses/noqat/domains", { method: "POST" }) // other hosts untouched
  assert.deepEqual(sent.map(([u]) => new URL(u).pathname), ["/sedra/app/businesses/qa-shop/domains", "/sedra/app/businesses/noqat/domains"])
  // A permanent QA business named by the id Core reported for it: refused until registered, then allowed; only
  // permanent QA handles can register an id.
  const { allowPermanentQaId } = await import("../qa-allowlist.mjs")
  const id = "ten_01M8HQ5PHGSR5Q0SYH9M9V5ZY9"
  await assert.rejects(fetch("https://api.example.test/sedra/customer/account/preferences", { method: "POST", body: JSON.stringify({ tenant_id: id }) }), /not a permanent QA business/)
  assert.throws(() => allowPermanentQaId("foulad-store", "ten_01AAAAAAAAAAAAAAAAAAAAAAAA"), /not a permanent QA business/)
  assert.throws(() => allowPermanentQaId("qa-shop", "foulad-store"), /not a tenant id/)
  allowPermanentQaId("qa-shop", id)
  await fetch("https://api.example.test/sedra/customer/account/preferences", { method: "POST", body: JSON.stringify({ tenant_id: id }) })
  assert.equal(new URL(sent.at(-1)[0]).pathname, "/sedra/customer/account/preferences")
})

test("no suite, fixture or workflow names noqat or arab-backup as a business it uses", () => {
  const dir = new URL("../", import.meta.url)
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") && f !== "qa-allowlist.mjs").map((f) => new URL(f, dir))
  files.push(new URL("env-fixtures.mjs", new URL("./", import.meta.url)), new URL("../../apps/mcp-gateway/test/mcp-e2e.test.mjs", dir), new URL("../../../.github/workflows/foulad-production-acceptance.yml", dir))
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*|#)/.test(l)).join("\n")
    assert.doesNotMatch(src, /["'`](noqat|arab-backup)["'`/]|QA_PK_NOQAT|QA_PK_ARAB_BACKUP|businesses\/(noqat|arab-backup)/, f.pathname)
  }
})
