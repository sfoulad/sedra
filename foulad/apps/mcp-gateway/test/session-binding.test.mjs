/**
 * MCP sessions are bound to the credential that opened them (MCP-S-01), and a refresh that Sedra answers with any
 * 4xx except 429 is invalid_grant (MCP-S-12).
 *
 * Self-contained: a fake Sedra Core (two credentials, two businesses) and the real Worker under `wrangler dev`
 * (local workerd, local Durable Objects and KV persisted to a temp dir). No network, no secrets.
 * Ports: free ports picked per run (outside the OS ephemeral range, so an outgoing connection cannot hold one), so
 * parallel runs and leftovers of an earlier run never clash. SESSION_TEST_PORT pins them: the Worker on it and the
 * fake Core on SESSION_TEST_PORT+1.
 */
import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import v8 from "node:v8"
import { DatabaseSync } from "node:sqlite"
import { credentialHash, decodeAuth, encodeAuth, isSedraError, isSessionId, refreshDecision, sameHash } from "../src/session-binding.ts"

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
/** A port nothing listens on, from 20000-29999 (below the OS ephemeral range, which starts at 32768 on Linux). */
async function freePort() {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + crypto.randomInt(10000)
    const ok = await new Promise((resolve) => {
      const probe = net.createServer()
      probe.once("error", () => resolve(false))
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
    })
    if (ok) return port
  }
  throw new Error("no free port in 20000-29999")
}
const PINNED = Number(process.env.SESSION_TEST_PORT || 0)
const PORT = PINNED || (await freePort())
const CORE_PORT = PINNED ? PINNED + 1 : await freePort()
const GW = `http://127.0.0.1:${PORT}`
const MCP = `${GW}/mcp`

/* ------------------------------------------------------------------ pure units */

const SEDRA_404 = { ok: false, status: "error", error: { code: "not_found", message: "Connection not found" } }

test("refresh: only Sedra saying the connection is gone revokes; hosting and routing faults are temporary", () => {
  // Sedra: the credential is revoked/expired/not allowed, or Sedra (its own envelope) no longer knows the connection.
  for (const s of [401, 403]) assert.equal(refreshDecision(s, null), "invalid_grant", String(s))
  assert.equal(refreshDecision(404, SEDRA_404), "invalid_grant")
  // A 404 without Sedra's envelope (an "application not found" page, a proxy, a router) never revokes a grant.
  for (const body of [null, "Application not found", { message: "Not Found" }, { error: "not found" }, { ok: false, error: { code: "not_found" } }, { ok: false, status: "error", error: { code: "" } }])
    assert.equal(refreshDecision(404, body), "temporarily_unavailable", JSON.stringify(body))
  // Other 4xx, 429, 5xx, redirects and network errors are temporary too, even with Sedra's envelope.
  for (const s of [400, 405, 409, 410, 422, 429, 301, 500, 502, 503]) assert.equal(refreshDecision(s, SEDRA_404), "temporarily_unavailable", String(s))
  assert.equal(refreshDecision(null), "temporarily_unavailable")
  for (const s of [200, 204]) assert.equal(refreshDecision(s), "ok", String(s))
  assert.ok(isSedraError(SEDRA_404) && !isSedraError(null) && !isSedraError("x") && !isSedraError({ ok: true, status: "error", error: { code: "x" } }))
})

test("auth context round-trips (including non-ASCII names); garbage decodes to null", async () => {
  const p = { apiToken: "sdr_ai_aaaaaaaaaaaa_" + "A".repeat(43), actorId: "apic_01JX1100000000000000000000", actorName: "متجر" }
  assert.deepEqual(decodeAuth(encodeAuth(p)), p)
  for (const v of [null, "", "%%%", btoa("{}"), btoa('{"apiToken":""}')]) assert.equal(decodeAuth(v), null, String(v))
  // FIPS 180-2 test vector. Credentials are random 256-bit-class tokens, not passwords: a fast digest is correct here.
  assert.equal(await credentialHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  const h = await credentialHash(p.apiToken)
  assert.match(h, /^[0-9a-f]{64}$/)
  assert.ok(sameHash(h, h))
  assert.ok(!sameHash(h, h.replace(/.$/, h.endsWith("0") ? "1" : "0")))
  assert.ok(!sameHash(undefined, h) && !sameHash("", ""))
  assert.ok(isSessionId("a".repeat(64)) && !isSessionId("A".repeat(64)) && !isSessionId("../x") && !isSessionId(null))
})

/* ------------------------------------------------------------------ fake Sedra Core */

const A = "sdr_ai_aaaaaaaaaaaa_" + "A".repeat(43) // victim: business ten_victim
const B = "sdr_ai_bbbbbbbbbbbb_" + "B".repeat(43) // another valid credential: business ten_attacker
const A2 = "sdr_ai_cccccccccccc_" + "C".repeat(43) // A's person reconnects with a new credential
const W = "sdr_ai_dddddddddddd_" + "D".repeat(43) // a credential whose catalogue offers the Business Workspace
const actors = {
  [A]: { id: "apic_01JXV100000000000000000000", name: "Victim connection", scopes: ["catalog:read"], memberships: { ten_victim: "viewer" } },
  [B]: { id: "apic_01JXA100000000000000000000", name: "Other connection", scopes: ["catalog:read"], memberships: { ten_attacker: "viewer" } },
  [A2]: { id: "apic_01JXV200000000000000000000", name: "Victim reconnected", scopes: ["catalog:read"], memberships: { ten_victim: "viewer" } },
  [W]: { id: "apic_01JXW100000000000000000000", name: "Workspace connection", scopes: ["catalog:read", "memory:read"], memberships: { ten_ws: "manager" } },
}
const cap = { name: "whoami.echo", title: "Echo", description: "echo", action: "read", scope: "catalog:read", min_role: "viewer", tenant_scoped: false, requires_approval: false, requires_idempotency_key: false, supports_dry_run: false, returns_untrusted_content: false, input_schema: { type: "object", properties: {} }, usable: true }
const memoryCap = { ...cap, name: "memory.context", title: "Business brief", scope: "memory:read", tenant_scoped: true }
/** capabilitiesAnswer: token -> { status, body } forced on /agent/capabilities (body: object = JSON, string = raw text). */
const core = { calls: [], revoked: new Set(), capabilitiesAnswer: new Map() }
const coreServer = http.createServer((req, res) => {
  const tok = (req.headers.authorization ?? "").replace(/^Bearer /, "")
  const actor = core.revoked.has(tok) ? undefined : actors[tok]
  req.resume()
  req.on("end", () => {
    core.calls.push({ method: req.method, url: req.url, actor: actor?.id ?? null })
    res.setHeader("content-type", "application/json")
    if (req.url.startsWith("/sedra/app/")) { res.statusCode = 404; return res.end("{}") }
    const forced = core.capabilitiesAnswer.get(tok)
    if (forced && req.url.endsWith("/agent/capabilities")) {
      res.statusCode = forced.status
      if (typeof forced.body === "string") res.setHeader("content-type", "text/html")
      return res.end(typeof forced.body === "string" ? forced.body : JSON.stringify(forced.body))
    }
    if (!actor) { res.statusCode = 401; return res.end(JSON.stringify({ ok: false, error: { code: "unauthenticated" } })) }
    if (req.url.endsWith("/agent/capabilities")) return res.end(JSON.stringify({ actor, capabilities: tok === W ? [cap, memoryCap] : [cap] }))
    if (req.url.includes("/agent/invoke/")) return res.end(JSON.stringify({ ok: true, status: "success", data: { executed_as: actor.id } }))
    res.statusCode = 404
    res.end("{}")
  })
})
/** Calls Core received with this actor's credential since `mark`. */
const callsAs = (actorId, mark) => core.calls.slice(mark).filter((c) => c.actor === actorId)

/* ------------------------------------------------------------------ the Worker under wrangler dev */

const persist = fs.mkdtempSync(path.join(os.tmpdir(), "sedra-mcp-session-"))
let worker = null
/** Everything wrangler printed (stdout and stderr), kept so a failure can show what the dev server did. */
let workerLog = ""
/** True once the Worker answered; a reload announced after that cuts requests off ("Your worker restarted mid-request"). */
let ready = false
let reloads = 0
async function startWorker() {
  ready = false
  const bin = path.join(APP, "node_modules", ".bin", "wrangler")
  worker = spawn(bin, ["dev", "--ip", "127.0.0.1", "--port", String(PORT), "--local-upstream", `127.0.0.1:${PORT}`, "--persist-to", persist, "--var", `FOULAD_API_URL:http://127.0.0.1:${CORE_PORT}`, "--var", `PUBLIC_URL:${GW}`, "--inspector-port", "0", "--show-interactive-dev-session=false", "--log-level", "log"], {
    cwd: APP,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_UPDATE_NOTIFIER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  workerLog = ""
  const onOutput = (d) => {
    workerLog += d
    if (ready && /Reloading local server/.test(String(d))) reloads++
  }
  worker.stdout.on("data", onOutput)
  worker.stderr.on("data", onOutput)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) throw new Error(`wrangler dev exited:\n${workerLog}`)
    const ok = await fetch(`${GW}/.well-known/oauth-authorization-server`).then((r) => r.ok).catch(() => false)
    if (ok) {
      ready = true
      return
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`wrangler dev did not start:\n${workerLog}`)
}
async function restartWorker() {
  await stopWorker()
  await startWorker() // new workerd process: every Durable Object starts fresh from its persisted storage
}
async function stopWorker() {
  if (!worker || worker.exitCode !== null) return
  const done = new Promise((r) => worker.once("exit", r))
  worker.kill("SIGTERM")
  await Promise.race([done, new Promise((r) => setTimeout(r, 10_000))])
  if (worker.exitCode === null) worker.kill("SIGKILL")
  worker = null
}

before(async () => {
  await new Promise((r) => coreServer.listen(CORE_PORT, "127.0.0.1", r))
  await startWorker()
})
after(async () => {
  await stopWorker()
  coreServer.close()
  fs.rmSync(persist, { recursive: true, force: true })
  // wrangler reloads the Worker when a file it watches changes (src/, wrangler.jsonc). Nothing in a test run may touch
  // those files while this suite runs: a reload drops requests in flight (503 "Your worker restarted mid-request" or a
  // closed socket). Fail here, naming the cause, instead of letting some later request fail without explanation.
  assert.equal(reloads, 0, `wrangler reloaded the Worker ${reloads}x after it was ready; a file under src/ or the Worker config changed during the run:\n${workerLog.split("\n").slice(-20).join("\n")}`)
})

/* ------------------------------------------------------------------ MCP over Streamable HTTP */

const headers = (tok, sid) => ({ "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok}`, "mcp-protocol-version": "2025-06-18", ...(sid ? { "mcp-session-id": sid } : {}) })
async function rpc(tok, sid, msg, url = MCP) {
  const r = await fetch(url, { method: "POST", headers: headers(tok, sid), body: JSON.stringify(msg) })
  const t = await r.text()
  const line = t.split("\n").find((l) => l.startsWith("data:"))
  let body = t
  try { body = line ? JSON.parse(line.slice(5)) : JSON.parse(t) } catch {}
  return { status: r.status, sid: r.headers.get("mcp-session-id"), body }
}
let nextId = 1
async function open(tok, url = MCP, onInit = () => {}) {
  const init = await rpc(tok, null, { jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "session-binding-test", version: "1" } } }, url)
  assert.equal(init.status, 200, JSON.stringify(init.body))
  assert.ok(init.sid)
  onInit(init)
  const n = await rpc(tok, init.sid, { jsonrpc: "2.0", method: "notifications/initialized" }, url)
  assert.equal(n.status, 202)
  return init.sid
}
const echo = (tok, sid, url = MCP) => rpc(tok, sid, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "whoami_echo", arguments: {} } }, url)
const executedAs = (r) => r.body?.result?.structuredContent?.data?.executed_as

test("another valid credential presenting a session id it did not open gets 404, and Core sees no call as the owner", async () => {
  const sid = await open(A)
  assert.equal(executedAs(await echo(A, sid)), "apic_01JXV100000000000000000000")

  const mark = core.calls.length
  const x = await echo(B, sid)
  assert.equal(x.status, 404, JSON.stringify(x.body))
  assert.equal(x.body?.error?.message, "Session not found")
  const w = await rpc(B, sid, { jsonrpc: "2.0", id: nextId++, method: "resources/read", params: { uri: "sedra://whoami" } })
  assert.equal(w.status, 404)
  const l = await rpc(B, sid, { jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} })
  assert.equal(l.status, 404)
  // The standalone SSE stream and session termination are bound too (B can neither listen in nor end A's session).
  const g = await fetch(MCP, { method: "GET", headers: { ...headers(B, sid), accept: "text/event-stream" } })
  assert.equal(g.status, 404)
  await g.body?.cancel()
  const d = await fetch(MCP, { method: "DELETE", headers: headers(B, sid) })
  assert.equal(d.status, 404)
  assert.deepEqual(callsAs("apic_01JXV100000000000000000000", mark), [], "Core must see no call made with the owner's credential")

  // The owner's session is untouched.
  assert.equal(executedAs(await echo(A, sid)), "apic_01JXV100000000000000000000")
})

test("a client-sent internal auth header is overwritten: B forging A's context on B's own session still runs as B", async () => {
  const sid = await open(B)
  const forgedAuth = Buffer.from(JSON.stringify({ apiToken: A, actorId: "apic_01JXV100000000000000000000", actorName: "Victim connection" })).toString("base64")
  const mark = core.calls.length
  const send = async (msg) => {
    const r = await fetch(MCP, { method: "POST", headers: { ...headers(B, sid), "x-sedra-mcp-auth": forgedAuth }, body: JSON.stringify(msg) })
    const t = await r.text()
    const line = t.split("\n").find((l) => l.startsWith("data:"))
    return { status: r.status, body: line ? JSON.parse(line.slice(5)) : t }
  }
  const call = await send({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "whoami_echo", arguments: {} } })
  assert.equal(call.status, 200, JSON.stringify(call.body))
  assert.equal(executedAs(call), "apic_01JXA100000000000000000000")
  const who = await send({ jsonrpc: "2.0", id: nextId++, method: "resources/read", params: { uri: "sedra://whoami" } })
  assert.equal(JSON.parse(who.body.result.contents[0].text).id, "apic_01JXA100000000000000000000")
  assert.deepEqual(callsAs("apic_01JXV100000000000000000000", mark), [], "Core must see no call made with the forged credential")
  // Also on initialize: a session opened with a forged header is bound to the real caller (B), not to A.
  const init = await fetch(MCP, { method: "POST", headers: { ...headers(B, null), "x-sedra-mcp-auth": forgedAuth }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "forged", version: "1" } } }) })
  assert.equal(init.status, 200)
  await init.body?.cancel()
  const sid2 = init.headers.get("mcp-session-id")
  assert.equal((await echo(A, sid2)).status, 404)
  assert.equal(executedAs(await echo(B, sid2)), "apic_01JXA100000000000000000000")
})

test("the root endpoint enforces the same binding", async () => {
  const sid = await open(A, `${GW}/`)
  assert.equal(executedAs(await echo(A, sid, `${GW}/`)), "apic_01JXV100000000000000000000")
  const mark = core.calls.length
  assert.equal((await echo(B, sid, `${GW}/`)).status, 404)
  assert.deepEqual(callsAs("apic_01JXV100000000000000000000", mark), [])
})

test("after the session object restarts, the owner keeps working as itself and a different first caller cannot adopt it", async () => {
  const sid = await open(A)
  assert.equal(executedAs(await echo(A, sid)), "apic_01JXV100000000000000000000")
  const other = await open(B)

  await restartWorker()

  // The first request after the restart comes from B with A's session id.
  const mark = core.calls.length
  assert.equal((await echo(B, sid)).status, 404)
  assert.deepEqual(callsAs("apic_01JXV100000000000000000000", mark), [])
  // A then continues in its session as A (not as whoever reached the restarted object first).
  const r = await echo(A, sid)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(executedAs(r), "apic_01JXV100000000000000000000")
  // And B's own session still runs as B.
  assert.equal(executedAs(await echo(B, other)), "apic_01JXA100000000000000000000")
})

/* Local Durable Object storage (wrangler dev): one SQLite file per object, `_cf_KV` holds ctx.storage (V8-serialized
   values) and `__miniflare_do_name` the object's name, here "streamable-http:<session id>". */
const DO_DIR = path.join(persist, "v3", "do", "foulad-os-mcp-FouladMCP")
function sessionDb(sid) {
  for (const f of fs.readdirSync(DO_DIR).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
    const db = new DatabaseSync(path.join(DO_DIR, f))
    const row = db.prepare("SELECT name FROM __miniflare_do_name").get()
    if (row?.name === `streamable-http:${sid}`) return db
    db.close()
  }
  throw new Error(`no storage for session ${sid}`)
}
const storedKeys = (sid) => {
  const db = sessionDb(sid)
  try { return db.prepare("SELECT key FROM _cf_KV").all().map((r) => r.key) } finally { db.close() }
}

/** Every stored value of a session (keys and V8-serialized values) searched for a text, e.g. a plaintext credential. */
const storageContains = (sid, text) => {
  const db = sessionDb(sid)
  try {
    const needle = Buffer.from(text)
    return db.prepare("SELECT key, value FROM _cf_KV").all().some((r) => String(r.key).includes(text) || (r.value != null && Buffer.from(r.value).includes(needle)) || (r.value != null && Buffer.from(r.value).includes(Buffer.from(text, "utf16le"))))
  } finally { db.close() }
}

test("a plaintext credential left in session storage by pre-binding sessions is deleted", async () => {
  const bound = await open(A)
  const legacy = await open(A)
  assert.ok(!storedKeys(bound).includes("props"), "new sessions never store props")
  assert.equal(storageContains(bound, A), false, "new sessions never store the credential text")
  await stopWorker()
  // Recreate what sessions opened before this change hold: start-time props with the plaintext Sedra credential.
  const legacyProps = v8.serialize({ apiToken: A, actorId: "apic_01JXV100000000000000000000", actorName: "Victim connection" })
  for (const sid of [bound, legacy]) {
    const db = sessionDb(sid)
    db.prepare("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES ('props', ?)").run(legacyProps)
    // The legacy session also predates binding.
    if (sid === legacy) db.prepare("DELETE FROM _cf_KV WHERE key = 'sedra:credential_sha256'").run()
    db.close()
  }
  assert.ok(storedKeys(bound).includes("props") && storedKeys(legacy).includes("props"))
  assert.ok(storageContains(bound, A) && storageContains(legacy, A), "the search finds the planted credential")
  await startWorker()
  assert.equal(executedAs(await echo(A, bound)), "apic_01JXV100000000000000000000")
  // An unbound (pre-binding) session is not adopted, even by the credential that opened it: the client re-initializes.
  assert.equal((await echo(A, legacy)).status, 404)
  await stopWorker()
  for (const sid of [bound, legacy]) assert.ok(!storedKeys(sid).includes("props"), `props left in session ${sid}`)
  // Not only the props key: no stored value of either session holds the credential text anywhere.
  for (const sid of [bound, legacy]) assert.equal(storageContains(sid, A), false, `credential text left in session ${sid}`)
  await startWorker()
})

test("workspace text follows the session's own credential: instructions at initialize, resource and prompts per request", async () => {
  let wInit, aInit
  const ws = await open(W, MCP, (r) => (wInit = r))
  const plain = await open(A, MCP, (r) => (aInit = r))
  assert.match(wInit.body.result.instructions, /memory_context/, "the opener's catalogue offers the workspace")
  assert.doesNotMatch(aInit.body.result.instructions, /memory_/, "no workspace text without memory.context")
  const list = async (tok, sid, method, key) => (await rpc(tok, sid, { jsonrpc: "2.0", id: nextId++, method, params: {} })).body.result[key]
  assert.ok((await list(W, ws, "resources/list", "resources")).some((r) => r.uri === "sedra://workspace"))
  assert.ok(!(await list(A, plain, "resources/list", "resources")).some((r) => r.uri === "sedra://workspace"))
  assert.ok((await list(W, ws, "prompts/list", "prompts")).some((p) => p.name === "resume_business"))
  assert.ok(!(await list(A, plain, "prompts/list", "prompts")).some((p) => p.name === "resume_business"))
  // Nobody else can read the workspace session's lists.
  assert.equal((await rpc(A, ws, { jsonrpc: "2.0", id: nextId++, method: "resources/list", params: {} })).status, 404)
  // After a restart (no start identity at all), per-request lists still follow the session's credential.
  await restartWorker()
  assert.ok((await list(W, ws, "resources/list", "resources")).some((r) => r.uri === "sedra://workspace"))
  assert.ok(!(await list(A, plain, "prompts/list", "prompts")).some((p) => p.name === "resume_business"))
})

test("revoking the credential kills the session; a new credential cannot take it over", async () => {
  const sid = await open(A2)
  assert.equal(executedAs(await echo(A2, sid)), "apic_01JXV200000000000000000000")
  core.revoked.add(A2)
  try {
    const r = await echo(A2, sid)
    assert.equal(r.status, 401)
    // Reconnecting with another credential gives a new session, never the old one.
    assert.equal((await echo(A, sid)).status, 404)
  } finally {
    core.revoked.delete(A2)
  }
})

/* ------------------------------------------------------------------ OAuth grant: binding and refresh */

const REDIRECT = "http://localhost:6274/oauth/callback"
async function oauthTokens(credential) {
  const reg = await (await fetch(`${GW}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Session binding test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json()
  assert.ok(reg.client_id, JSON.stringify(reg))
  const verifier = crypto.randomBytes(32).toString("base64url")
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "st", scope: "sedra", resource: MCP })
  const page = await fetch(`${GW}/authorize?${q}`)
  assert.equal(page.status, 200)
  const html = await page.text()
  const s = /name="s" value="([^"]+)"/.exec(html)[1]
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1]
  const post = await fetch(`${GW}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: GW }, body: new URLSearchParams({ state_id: s, csrf, token: credential }) })
  assert.equal(post.status, 302, await post.text())
  const code = new URL(post.headers.get("location")).searchParams.get("code")
  const tok = await (await fetch(`${GW}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: MCP }) })).json()
  assert.ok(tok.access_token && tok.refresh_token, JSON.stringify(tok))
  return { ...tok, client_id: reg.client_id }
}
const refresh = (t) => fetch(`${GW}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id, resource: MCP }) })

test("OAuth: another grant's access token cannot use a session opened by this grant", async () => {
  const ta = await oauthTokens(A)
  const tb = await oauthTokens(B)
  const sid = await open(ta.access_token)
  assert.equal(executedAs(await echo(ta.access_token, sid)), "apic_01JXV100000000000000000000")
  const mark = core.calls.length
  assert.equal((await echo(tb.access_token, sid)).status, 404)
  assert.deepEqual(callsAs("apic_01JXV100000000000000000000", mark), [])
  // The owner's refreshed access token (same grant, same Sedra credential) keeps the session.
  const r = await refresh(ta)
  assert.equal(r.status, 200)
  const fresh = await r.json()
  assert.equal(executedAs(await echo(fresh.access_token, sid)), "apic_01JXV100000000000000000000")
})

test("OAuth: a refresh that Sedra answers with 404 (its own error envelope) is invalid_grant and revokes the grant", async () => {
  const t = await oauthTokens(A)
  const sid = await open(t.access_token)
  core.capabilitiesAnswer.set(A, { status: 404, body: SEDRA_404 })
  try {
    const r = await refresh(t)
    const j = await r.json()
    assert.equal(r.status, 400, JSON.stringify(j))
    assert.equal(j.error, "invalid_grant")
    // The revoked grant's access token no longer reaches the session.
    assert.equal((await echo(t.access_token, sid)).status, 401)
  } finally {
    core.capabilitiesAnswer.delete(A)
  }
})

test("OAuth: 429, and hosting or routing faults (404 page, 400, 405), are temporary and keep the grant", async () => {
  // Its own connection: the token endpoint allows 10 calls a minute per connection (bearer-check.ts), and the other
  // OAuth tests already used connection A's budget this minute.
  const t = await oauthTokens(W)
  const sid = await open(t.access_token)
  for (const answer of [{ status: 429, body: { ok: false, status: "error", error: { code: "rate_limited" } } }, { status: 404, body: "<html>Application not found</html>" }, { status: 404, body: { message: "Not Found" } }, { status: 400, body: { message: "Bad Request" } }, { status: 405, body: "Method Not Allowed" }]) {
    core.capabilitiesAnswer.set(W, answer)
    try {
      const r = await refresh(t)
      const j = await r.json()
      assert.equal(j.error, "temporarily_unavailable", `${answer.status} ${JSON.stringify(answer.body)} -> ${JSON.stringify(j)}`)
    } finally {
      core.capabilitiesAnswer.delete(W)
    }
  }
  // The grant survived every fault: the refresh works once Sedra answers again, and the session still answers.
  const r = await refresh(t)
  assert.equal(r.status, 200)
  assert.equal(executedAs(await echo((await r.json()).access_token, sid)), "apic_01JXW100000000000000000000")
})
