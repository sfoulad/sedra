import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { stats, toolSurface, envelopeConsistent } from "./baseline.mjs"

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("stats: percentiles over a small sample, ignoring non-numbers", () => {
  const s = stats([10, 20, 30, 40, 100, NaN])
  assert.equal(s.n, 5); assert.equal(s.p50_ms, 30); assert.equal(s.p95_ms, 100); assert.equal(s.max_ms, 100)
  assert.equal(stats([]).n, 0)
})

test("toolSurface counts annotations, titles and size", () => {
  const t = toolSurface([
    { name: "a", title: "A", description: "xx", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    { name: "b", description: "yyyy", annotations: { readOnlyHint: false, destructiveHint: true } },
  ])
  assert.equal(t.tools, 2); assert.equal(t.read_only, 1); assert.equal(t.destructive, 1); assert.equal(t.missing_annotations, 1); assert.equal(t.missing_title, 1)
  assert.equal(t.description_chars.total, 6)
})

test("envelopeConsistent compares text and structuredContent", () => {
  const env = { ok: true, status: "ok", data: { a: 1 } }
  assert.equal(envelopeConsistent({ structuredContent: env, content: [{ text: "SECURITY NOTICE: x\n\n" + JSON.stringify(env) }] }), true)
  assert.equal(envelopeConsistent({ structuredContent: env, content: [{ text: JSON.stringify({ ok: false }) }] }), false)
  assert.equal(envelopeConsistent({ content: [{ text: "{}" }] }), false)
})

const haveClient = fs.existsSync(path.join(BENCH, "..", "lib", "mcp-client.mjs"))
test("record-baseline refuses a non-local gateway and exits BLOCKED without the harness client", { skip: false }, () => {
  const r = spawnSync(process.execPath, [path.join(BENCH, "record-baseline.mjs")], { encoding: "utf8", env: { ...process.env, GATEWAY: "https://mcp.sedra.one" } })
  assert.equal(r.status, haveClient ? 2 : 3, r.stderr)
})

test("record-baseline against a mock local gateway", { skip: haveClient ? false : "lib/mcp-client.mjs (acceptance harness) is not on this branch" }, async () => {
  const tools = [{ name: "tenants_list", title: "Businesses", description: "d", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, { name: "select_business", title: "Select", description: "d", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }]
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const m = JSON.parse(b); const send = (result) => { res.setHeader("content-type", "application/json"); res.setHeader("mcp-session-id", "s1"); res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })) }
      if (m.method === "initialize") return send({ serverInfo: { name: "sedra" }, capabilities: {} })
      if (m.method === "tools/list") return send({ tools })
      if (m.method === "tools/call") { const env = { ok: true, status: "ok", data: [] }; return send({ content: [{ type: "text", text: JSON.stringify(env) }], structuredContent: env }) }
      res.end("{}")
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-"))
  fs.writeFileSync(path.join(dir, "s.json"), JSON.stringify({ api_clients: { operator: { token: "sdr_ai_mock" } } }))
  const out = path.join(dir, "o.json")
  const r = await new Promise((resolve) => {
    let so = "", se = ""
    const p = spawn(process.execPath, [path.join(BENCH, "record-baseline.mjs")], { env: { ...process.env, GATEWAY: `http://127.0.0.1:${srv.address().port}`, SECRETS: path.join(dir, "s.json"), N: "2", OUT: out } })
    p.stdout.on("data", (d) => (so += d)); p.stderr.on("data", (d) => (se += d))
    p.on("close", (status) => resolve({ status, stdout: so, stderr: se }))
  })
  srv.close()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const j = JSON.parse(fs.readFileSync(out, "utf8"))
  assert.equal(j.tool_surface.tools, 2)
  assert.equal(j.tools.tenants_list.ok_rate, 1)
  assert.equal(j.tools.reports_business_overview.available, false)
})
