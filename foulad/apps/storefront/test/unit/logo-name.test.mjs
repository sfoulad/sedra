import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

test("a long store name is isolated and truncated at its end, in Arabic too", async () => {
  const sf = await storefront()
  const { html } = await sf.get("/cart", { lang: "ar" })
  assert.match(html, /<a class="logo"[^>]*><bdi class="logo-name">/)
  assert.match(html, /\.logo-name\{[^}]*text-overflow:ellipsis/)
})
