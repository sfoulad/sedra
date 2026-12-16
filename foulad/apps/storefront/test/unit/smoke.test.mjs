/** The offline harness itself: the Worker renders core pages against the fixture backend in both languages. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

test("home, product list, product page and health render offline", async () => {
  const sf = await storefront()
  for (const lang of ["en", "ar"]) {
    for (const path of ["/", "/products", "/products/in-stock-a", "/cart", "/search"]) {
      const r = await sf.get(path, { lang })
      assert.equal(r.status, 200, `${lang} ${path}`)
      assert.match(r.html, new RegExp(`<html lang="${lang}"`), `${lang} ${path}`)
    }
  }
  assert.equal((await sf.get("/health")).status, 200)
})

test("the harness records the Store API calls the Worker makes", async () => {
  const sf = await storefront()
  await sf.get("/products")
  assert.ok(sf.backend.calls.some((c) => c.path.startsWith("/store/products?")))
})
