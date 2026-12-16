/** The test helper that reads visible text: single-pass entity decoding and case-insensitive hidden elements. */
import test from "node:test"
import assert from "node:assert/strict"
import { visibleText } from "../helpers/harness.mjs"

test("visibleText decodes each reference once and skips hidden elements whatever their case or attributes", () => {
  assert.equal(visibleText("<p>a &amp;lt; b &lt; c &#39;d&#x27;</p>"), "a &lt; b < c 'd'")
  assert.equal(visibleText('<HEAD><TITLE>t</TITLE></HEAD><SCRIPT type="x">bad()</SCRIPT ><Style media="all" >p{}</style><p>ok</p><script\n>x</script\t>'), "ok")
  assert.equal(visibleText("<p>BHD&nbsp;1</p>"), "BHD 1")
})
