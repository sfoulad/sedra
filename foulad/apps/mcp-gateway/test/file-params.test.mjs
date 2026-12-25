import test from "node:test"
import assert from "node:assert/strict"
import { toMcpTool, isOpenWorld } from "../src/tools.ts"

const cap = (name, properties) => ({ name, title: name, description: "d", action: "write", scope: "storefront:write", min_role: "operator", tenant_scoped: true, requires_idempotency_key: true, requires_approval: false, input_schema: { type: "object", properties, required: [] } })
const file = { type: "object", properties: { download_url: { type: "string" }, file_id: { type: "string" }, mime_type: { type: "string" }, file_name: { type: "string" } }, required: ["download_url", "file_id"] }

test("a file argument is announced to ChatGPT as openai/fileParams", () => {
  assert.deepEqual(toMcpTool(cap("media.import_attachment", { file, title: { type: "string" } }))._meta, { "openai/fileParams": ["file"] })
  assert.equal(isOpenWorld({ name: "media.import_attachment" }), true)
})

test("other tools carry no file metadata", () => {
  assert.equal("_meta" in toMcpTool(cap("media.update", { id: { type: "string" }, alt: { type: "object", properties: { en: {}, ar: {} } } })), false)
})
