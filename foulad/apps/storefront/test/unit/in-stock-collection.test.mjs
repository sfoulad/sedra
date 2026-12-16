/** product_collection filter "in_stock": only products with stock available now, read live; hidden when none are. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product } from "../helpers/harness.mjs"

const handles = (html) => [...html.matchAll(/<a class="card[^"]*" href="\/products\/([^"]+)"/g)].map((m) => m[1])
const site = (sections) => ({ mode: "published", config: { home: { sections } } })
const unmanaged = (p) => ({ ...p, variants: p.variants.map((v) => ({ ...v, manage_inventory: false, inventory_quantity: 0 })) })

test("shows only in-stock products (unmanaged inventory counts as available), up to the section's limit", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("ok-1", 9, 4), product("sold-2", 3, 0), unmanaged(product("always", 2, 0)), product("ok-2", 2, 50)]
  sf.backend.site = site([{ type: "hero", title: { en: "Hi" } }, { type: "product_collection", title: { en: "In stock now" }, filter: "in_stock", limit: 2 }])
  const r = await sf.get("/")
  assert.deepEqual(handles(r.html), ["ok-1", "always"])
  assert.ok(r.text.includes("In stock now"))
})

test("reads a wider page so sold-out products do not leave the section short, and reads availability live", async () => {
  const sf = await storefront()
  sf.backend.site = site([{ type: "product_collection", filter: "in_stock", limit: 2 }])
  await sf.get("/")
  const reads = sf.backend.calls.filter((c) => c.path.startsWith("/store/products"))
  const catalog = reads.filter((c) => !decodeURIComponent(c.path).includes("inventory_quantity"))
  const stock = reads.filter((c) => decodeURIComponent(c.path).includes("inventory_quantity"))
  assert.ok(catalog.some((c) => /[?&]limit=48\b/.test(c.path)), "wider catalog page")
  assert.ok(stock.some((c) => /[?&]limit=48\b/.test(c.path)), "live availability read for the same page")
  for (const c of catalog) assert.doesNotMatch(decodeURIComponent(c.path), /inventory_quantity|manage_inventory/, "no stock in the cacheable read")
})

test("the section is hidden when nothing is in stock; other sections still render", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("sold-2", 3, 0)]
  sf.backend.site = site([{ type: "text", title: { en: "About us" }, body: { en: "Hello" } }, { type: "product_collection", title: { en: "In stock now" }, filter: "in_stock" }])
  const r = await sf.get("/")
  assert.equal(r.status, 200)
  assert.deepEqual(handles(r.html), [])
  assert.ok(!r.text.includes("In stock now"))
  assert.ok(r.text.includes("About us"))
})

test("without the filter nothing changes: sold-out products stay listed after in-stock ones", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("ok-1", 9, 4)]
  sf.backend.site = site([{ type: "product_collection", title: { en: "New" } }])
  assert.deepEqual(handles((await sf.get("/")).html), ["ok-1", "sold-1"])
})

test("picked products with the filter: only the picked ones that are in stock", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("ok-1", 9, 4), product("ok-2", 2, 5)]
  sf.backend.site = site([{ type: "product_collection", product_ids: ["prod_sold-1", "prod_ok-2"], filter: "in_stock" }])
  assert.deepEqual(handles((await sf.get("/")).html), ["ok-2"])
})
