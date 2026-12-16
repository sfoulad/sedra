/** safeLocalPath: offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { safeLocalPath } from "../src/safe-path.ts"

const O = "https://store.test"

test("rejects anything a browser could read as another host", () => {
  for (const v of ["/\\x", "/%5Cx", "/%5cx", "//x", "/%2F%2Fx", "/%2f/x", "https://x", "\\\\x", "/\t/x", "/\n/x", "/\r/x", "/.//x", "/..//x", "/a/%5C..", "x", "", undefined, null, 42, "javascript:alert(1)", "/" + "a".repeat(2100)])
    assert.equal(safeLocalPath(v, O), "/", JSON.stringify(v))
})

test("keeps local paths with query and fragment", () => {
  assert.equal(safeLocalPath("/products?x=1", O), "/products?x=1")
  assert.equal(safeLocalPath("/products/a#reviews", O), "/products/a#reviews")
  assert.equal(safeLocalPath("/", O), "/")
})

test("fallback and base", () => {
  assert.equal(safeLocalPath("//x", O, "", "/account"), "/account")
  assert.equal(safeLocalPath("/account/orders?x=1", O, "/account"), "/account/orders?x=1")
  assert.equal(safeLocalPath("/account", O, "/account"), "/account")
  assert.equal(safeLocalPath("/accounts", O, "/account"), "/account")
  assert.equal(safeLocalPath("/shop/x", O, "/account"), "/account")
  assert.equal(safeLocalPath("/account/../shop", O, "/account"), "/account")
})
