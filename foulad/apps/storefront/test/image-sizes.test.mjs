// Unit test (no server): node --test test/image-sizes.test.mjs (Node 22.6+ strips the TypeScript types).
import test from "node:test"
import assert from "node:assert/strict"
import { responsiveSrcset, setCatalogImageSizes } from "../src/image-sizes.ts"

const lib = "https://media.sedra.one/media/midad/uploads/0123456789abcdef-o.jpg"
const cat = "https://media.sedra.one/media/midad/products/pen-1.jpg"

test("library uploads always get their sizes", () => {
  assert.equal(responsiveSrcset(lib, false), [480, 960, 1600].map((w) => `https://media.sedra.one/media/midad/uploads/0123456789abcdef-w${w}.webp ${w}w`).join(", "))
})
test("catalog photos get sizes only when the switch is on", () => {
  assert.equal(responsiveSrcset(cat, false), null)
  assert.equal(responsiveSrcset(cat, true), [480, 960, 1600].map((w) => `https://media.sedra.one/media/midad/products/pen-1-w${w}.webp ${w}w`).join(", "))
  setCatalogImageSizes(true)
  assert.notEqual(responsiveSrcset(cat), null)
  setCatalogImageSizes(false)
  assert.equal(responsiveSrcset(cat), null)
})
test("other hosts and paths are left alone", () => {
  assert.equal(responsiveSrcset("https://example.com/media/midad/products/a.jpg", true), null)
  assert.equal(responsiveSrcset("https://media.sedra.one/media/midad/products/a.webp", true), null)
})
