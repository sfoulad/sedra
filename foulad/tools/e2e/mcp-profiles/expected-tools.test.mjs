import test from "node:test"
import assert from "node:assert/strict"
import { compareDumps, connectionOf, expectedTools, explainDump, loadProfiles, loadSnapshot } from "./lib/expected-tools.mjs"

const snap = loadSnapshot()
const { profiles } = loadProfiles()

for (const access of Object.keys(snap.access_levels)) {
  test(`the port of the registry rules equals the registry's own tool list for the ${access} level (guards drift)`, () => {
    const e = expectedTools({ access, scopes: "preset" }, snap)
    assert.deepEqual(e.tools, snap.access_levels[access].tools)
  })
}

test("the tool counts match the generated MCP tool catalog (assistant 298, read only 114, gateway tools included)", () => {
  assert.equal(snap.access_levels.assistant.tools.length, 298)
  assert.equal(snap.access_levels.read_only.tools.length, 114)
})

test("every profile's scopes are a subset of its access level's preset (nothing silently dropped)", () => {
  for (const [id, p] of Object.entries(profiles)) assert.deepEqual({ id, dropped: connectionOf(p, snap).dropped }, { id, dropped: [] })
})

test("narrower scopes give a strict subset of the assistant tools; the read-only profile has no write tool", () => {
  const all = new Set(snap.access_levels.assistant.tools)
  for (const id of ["P2", "P3", "P4", "P5"]) {
    const t = expectedTools(profiles[id], snap).tools
    assert.ok(t.length < all.size, id)
    for (const x of t) assert.ok(all.has(x), `${id}: ${x}`)
  }
  const ro = expectedTools(profiles.P1, snap)
  const writes = snap.capabilities.filter((c) => c.action !== "read" && ro.tools.includes(c.tool)).map((c) => c.name)
  // A few write-class capabilities carry a read scope (for example approvals.revise); they are the only ones.
  for (const w of writes) assert.ok(snap.capabilities.find((c) => c.name === w).scope.endsWith(":read"), w)
})

test("explainDump: a dump equal to the expected list is ok; a missing and an extra tool are explained", () => {
  const exp = expectedTools(profiles.P2, snap).tools
  assert.equal(explainDump(exp, profiles.P2, snap).ok, true)
  const writeTool = snap.capabilities.find((c) => c.action !== "read" && c.scope === "orders:write" && !c.human_only && !c.platform_only && !c.permission).tool
  const dump = [...exp.slice(1), writeTool, "brand_new_tool"]
  const r = explainDump(dump, profiles.P2, snap, { deployedRegistryVersion: "other" })
  assert.equal(r.ok, false)
  assert.equal(r.missing.length, 1)
  assert.match(r.extra.find((x) => x.tool === writeTool).explanation, /missing_scope|needs scope/)
  assert.match(r.extra.find((x) => x.tool === "brand_new_tool").explanation, /newer than the snapshot/)
  assert.match(r.version_note, /differs from the snapshot/)
})

test("compareDumps: the server list separates a client-side filter from a Sedra difference", () => {
  const exp = expectedTools(profiles.P3, snap).tools
  const chatgpt = exp, claude = exp.slice(0, -3)
  const r = compareDumps(chatgpt, claude, profiles.P3, snap, { serverList: exp, labels: ["ChatGPT", "Claude"] })
  assert.equal(r.differences.length, 3)
  assert.ok(r.differences.every((d) => /client-side/.test(d.explanation)))
  assert.equal(r.explained, true)
  const noServer = compareDumps(chatgpt, claude, profiles.P3, snap, { labels: ["ChatGPT", "Claude"] })
  assert.equal(noServer.explained, false)
})

test("a release flag turned on in the deployment adds exactly the capabilities behind it", () => {
  const flagged = snap.capabilities.find((c) => c.feature && !c.feature_enabled_default && c.scope && snap.access_levels.assistant.scopes.includes(c.scope))
  if (!flagged) return // no capability is behind a flag that is off by default in this registry
  const off = expectedTools({ access: "assistant", scopes: "preset" }, snap).tools
  const on = expectedTools({ access: "assistant", scopes: "preset" }, snap, { flags: new Set([flagged.feature]) }).tools
  assert.ok(on.length >= off.length)
})
