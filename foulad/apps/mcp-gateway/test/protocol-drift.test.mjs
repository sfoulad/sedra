/** Protocol drift: the SDK's latest version and the declared capabilities must match docs/mcp-protocol.md. Offline. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js"

const doc = readFileSync(new URL("../../../docs/mcp-protocol.md", import.meta.url), "utf8")
const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

test("the document names every protocol version the SDK answers, and the SDK version in use", () => {
  for (const v of SUPPORTED_PROTOCOL_VERSIONS) assert.ok(doc.includes(v), `docs/mcp-protocol.md must mention ${v}`)
  assert.ok(doc.includes(`\`${LATEST_PROTOCOL_VERSION}\``))
  assert.ok(doc.includes(`sdk\` ${pkg.dependencies["@modelcontextprotocol/sdk"]}`) || doc.includes(`sdk ${pkg.dependencies["@modelcontextprotocol/sdk"]}`) || doc.includes(`${pkg.dependencies["@modelcontextprotocol/sdk"]}`), "the SDK version in package.json is documented")
})

test("declared server capabilities match the document: tools.listChanged, resources, prompts; no extensions, tasks or elicitation", () => {
  const m = /capabilities: (\{.*\}), instructions/.exec(index)
  assert.ok(m, "newServer declares capabilities")
  assert.match(m[1], /tools: \{ listChanged: true \}/)
  assert.match(m[1], /resources: \{\}/)
  assert.match(m[1], /prompts: \{\}/)
  assert.doesNotMatch(m[1], /tasks|elicitation|extensions|logging|subscribe/)
  assert.match(doc, /no `extensions`, no tasks, no elicitation, no subscriptions/)
})

test("optional features are not required: the gateway adds no protocol feature a legacy client must support", () => {
  assert.doesNotMatch(index, /elicitInput|createMessage|listRoots/)
})

test("the unused modern SDK dependency is still unused (importing it is the dual-era decision in the document)", () => {
  assert.equal(/@modelcontextprotocol\/server/.test(readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")), false)
  assert.ok(doc.includes("@modelcontextprotocol/server"))
})
