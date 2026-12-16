import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { toolSetSignature } from "../src/tools.ts"

const cap = (name, extra = {}) => ({ name, usable: true, platform_only: false, human_only: false, ...extra })

test("the tool-set signature changes when the connection's usable tools change (View to Edit)", () => {
  const view = [cap("website.get"), cap("website.update_draft", { usable: false })]
  const edit = [cap("website.get"), cap("website.update_draft")]
  assert.equal(toolSetSignature(view), "website.get")
  assert.equal(toolSetSignature(edit), "website.get,website.update_draft")
  assert.notEqual(toolSetSignature(view), toolSetSignature(edit))
})

test("the signature is stable: order-independent, never lists platform-only or human-only capabilities", () => {
  const a = [cap("b"), cap("a"), cap("p", { platform_only: true }), cap("h", { human_only: true })]
  assert.equal(toolSetSignature(a), "a,b")
  assert.equal(toolSetSignature([...a].reverse()), "a,b")
})

test("the server advertises tools.listChanged and notifies after a permission change", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  assert.match(src, /tools: \{ listChanged: true \}/)
  assert.match(src, /sendToolListChanged\(\)/)
  assert.match(src, /LISTED_TOOLS_KEY, toolSetSignature\(cat\.capabilities\)/)
})
