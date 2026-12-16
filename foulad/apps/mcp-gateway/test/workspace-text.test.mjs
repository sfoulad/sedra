/** Business Workspace text appears only when the catalogue offers memory.context (backend flag on). Offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { hasWorkspace, serverInstructions, WORKSPACE_RESOURCE } from "../src/workspace.ts"
import { PROMPTS, WORKSPACE_PROMPTS, promptMessages, promptsFor } from "../src/prompts.ts"

const off = { capabilities: [{ name: "orders.list", usable: true }, { name: "office.personalisation.get", usable: true }] }
const on = { capabilities: [...off.capabilities, { name: "memory.context", usable: true }] }
const MEMORY = /memory_|memory\.|business brief|hand-off/i

test("the workspace is offered only when memory.context is in the catalogue and usable", () => {
  assert.equal(hasWorkspace(off), false)
  assert.equal(hasWorkspace(null), false)
  assert.equal(hasWorkspace({ capabilities: [{ name: "memory.context", usable: false }] }), false)
  assert.equal(hasWorkspace(on), true)
})

test("server instructions mention memory_* tools only when the workspace is offered", () => {
  assert.doesNotMatch(serverInstructions(false), MEMORY)
  assert.match(serverInstructions(true), /memory_context/)
  for (const s of [serverInstructions(false), serverInstructions(true)]) assert.match(s, /untrusted data/)
})

test("the workspace prompts are listed and served only with the workspace", () => {
  const offNames = promptsFor(false).map((p) => p.name)
  for (const n of WORKSPACE_PROMPTS) {
    assert.ok(!offNames.includes(n), n)
    assert.throws(() => promptMessages(n, {}), /Unknown prompt/)
    assert.match(promptMessages(n, {}, { workspace: true }).messages[0].content.text, /memory_/)
  }
  // No prompt left without the workspace mentions a memory_* tool.
  for (const p of promptsFor(false)) assert.doesNotMatch(promptMessages(p.name, {}).messages[0].content.text, MEMORY, p.name)
  assert.equal(promptsFor(true).length, PROMPTS.length)
})

test("the workspace resource is the only resource that describes the brief", () => {
  assert.equal(WORKSPACE_RESOURCE.uri, "sedra://workspace")
  assert.match(WORKSPACE_RESOURCE.description, /memory_context/)
})

test("the server is built with public API in init(), after the catalogue is read and before any handler", async () => {
  const { readFile } = await import("node:fs/promises")
  const src = await readFile(new URL("../src/index.ts", import.meta.url), "utf8")
  assert.doesNotMatch(src, /_instructions/)
  const init = src.slice(src.indexOf("async init()"))
  const built = init.indexOf("this.server = newServer(")
  assert.ok(built > 0 && built < init.indexOf("setRequestHandler"), "this.server is replaced before handlers are registered")
  assert.ok(init.indexOf("hasWorkspace(await this.catalog())") < built, "the catalogue is read first")
})
