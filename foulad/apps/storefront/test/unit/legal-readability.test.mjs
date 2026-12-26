/** Cart and checkout always link the legal pages that exist, and panels stay readable under any stored palette. */
import test from "node:test"
import assert from "node:assert/strict"
import { load } from "../helpers/harness.mjs"

const N = await load("nav.ts")
const V = await load("views.tsx")
const C = await load("contrast.ts")

test("legal links: the merchant's own pages and links, else the platform's terms and privacy, and no invented refund page", () => {
  assert.deepEqual(N.legalLinks({}, "en").map((n) => n.href), ["https://sedra.one/terms", "https://sedra.one/privacy"])
  const site = {
    navigation: { footer: [{ label: { en: "Privacy", ar: "الخصوصية" }, href: "/pages/data" }] },
    pages: [{ slug: "refunds", title: { en: "Refunds" }, sections: [{ type: "text" }] }, { slug: "terms", title: { en: "Terms" }, sections: [{ type: "text", hidden: true }] }],
  }
  assert.deepEqual(N.legalLinks(site, "en").map((n) => n.href), ["https://sedra.one/terms", "/pages/data", "/pages/refunds"])
})

test("a panel colour that text cannot be read on is replaced by the page colour", () => {
  const k = V.themeTokens({ colors: { background: "#ffffff", surface: "#000000", text: "#000000", muted: "#000000" } })
  for (const fg of [k.text, k.muted]) assert.ok(C.contrast(C.parseColor(fg), C.parseColor(k.surface)) >= 4.5)
  assert.equal(V.themeTokens({ colors: { surface: "#f4f4f5" } }).surface, "#f4f4f5")
})
