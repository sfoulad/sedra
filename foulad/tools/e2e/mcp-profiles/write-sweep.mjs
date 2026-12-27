#!/usr/bin/env node
/**
 * AI connection profiles, black box through the MCP gateway, on a local stack only.
 *
 *   NODE_ENV=development FOULAD_SEED_OUTPUT=/tmp/mcp-profiles.json npx medusa exec ./src/scripts/ci-mcp-profiles-setup.ts
 *   GATEWAY=http://127.0.0.1:8790 BASE_URL=http://localhost:9000 MCP_PROFILES=/tmp/mcp-profiles.json \
 *   DATABASE_URL=postgres://... node write-sweep.mjs
 *
 * For every profile, every write tool the connection is offered is called: for another profile's business (refused,
 * nothing changes), as a dry run, for real, and again with the same key. Each call is checked against the database
 * (all business tables), the audit log and the approval requests. Write tools the profile is not offered are called
 * too and must be refused. The outcome per tool is pinned in write-sweep-expected.json (--record rewrites it, only
 * after a fully passing run, and the rewrite is a reviewed change). Independently of that file, money writes must only
 * ever create approval requests, and refusals of writes that are not offered must carry the reason the capability
 * catalogue implies. The live, every-offered-write layer of the acceptance profiles (profiles.json, runner.mjs is the
 * scenario layer). This is a script client, not Claude or ChatGPT.
 */
import { execFile } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { JOURNEYS } from "./write-sweep-journeys.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXPECTED = path.join(HERE, "write-sweep-expected.json")
const RECORD = process.argv.includes("--record")
const GW = (process.env.GATEWAY || "http://127.0.0.1:8790").replace(/\/$/, "")
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const DB = process.env.DATABASE_URL
const local = (u) => { try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(u).hostname) } catch { return false } }
if (![GW, BASE, DB].every(local) || !process.env.MCP_PROFILES) { console.error("Refusing: GATEWAY, BASE_URL and DATABASE_URL must be on this machine, and MCP_PROFILES must be set"); process.exit(2) }
const S = JSON.parse(fs.readFileSync(process.env.MCP_PROFILES, "utf8"))
const expected = fs.existsSync(EXPECTED) ? JSON.parse(fs.readFileSync(EXPECTED, "utf8")) : {}

const run = promisify(execFile)
const sql = async (q) => (await run("psql", [DB, "-tAqF", "\t", "-c", q], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t"))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rid = () => crypto.randomBytes(6).toString("hex")
const assert = (c, m) => { if (!c) throw new Error(m) }

/* ------------------------------------------------------------------------------------------ database */

// Governance, sign-in, engine bookkeeping and the internal specialist scheduler (foulad_workforce_*, which subscribers
// write on their own time): checked separately (audit, idempotency, approvals) or not business data.
const NOT_BUSINESS = /^(foulad_audit_log|foulad_idempotency_record|foulad_approval_request|foulad_api_client|foulad_job_run|workflow_execution|script_migrations|link_module_migrations|mikro_orm_migrations|foulad_app_session|sedra_rate|foulad_rate)|^foulad_workforce_|notification/
// The specialists also raise and close their own tasks and alerts whenever they next run. Only rows they authored are
// left out; a change made through a credential still writes an activity row under that credential.
const OWN_TIME = {
  foulad_business_activity: "where not (actor_type = 'system' and coalesce(actor_id,'') like 'sedra_workforce%')",
  foulad_business_assignment: "where not (coalesce(source_type,'') = 'system' and coalesce(source_actor_id,'') like 'sedra_workforce%')",
}
let tables
async function fingerprint() {
  tables ??= (await sql("select tablename from pg_tables where schemaname='public' order by 1")).map((r) => r[0]).filter((t) => !NOT_BUSINESS.test(t))
  const q = tables.map((t) => `select '${t}', count(*)::text || ':' || md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) from "${t}" x ${OWN_TIME[t] ?? ""}`).join(" union all ")
  return new Map(await sql(q))
}
const changed = (a, b) => [...b].filter(([t, h]) => a.get(t) !== h).map(([t]) => t).sort()
/** Waits until subscribers have finished: two equal fingerprints in a row. */
async function settled() {
  let prev = await fingerprint()
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    const next = await fingerprint()
    if (!changed(prev, next).length) return next
    prev = next
  }
  return prev
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const auditRows = async (clientId, capability, requestId) => sql(`select status, coalesce(tenant_id,''), coalesce(channel,'') from foulad_audit_log where actor_id=${q(clientId)} and capability=${q(capability)} and request_id=${q(requestId)}`)

/* ------------------------------------------------------------------------------------------ transport */

async function rpc(token, method, params, sid) {
  const r = await fetch(GW + "/", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }) })
  const text = await r.text()
  let data = null
  try { data = text.includes("data:") ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5)) : text ? JSON.parse(text) : null } catch { data = null }
  return { status: r.status, sid: r.headers.get("mcp-session-id"), data }
}
async function session(token) {
  const init = await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sedra-profile-acceptance", version: "1" } })
  if (init.status !== 200) return { status: init.status }
  await rpc(token, "notifications/initialized", {}, init.sid)
  return {
    status: 200,
    list: async () => (await rpc(token, "tools/list", {}, init.sid)).data?.result?.tools ?? [],
    call: async (name, args) => {
      for (let i = 0; ; i++) {
        const r = await rpc(token, "tools/call", { name, arguments: args }, init.sid)
        const res = r.data?.result
        const body = res?.structuredContent ?? { ok: false, error: { code: r.data?.error ? "protocol_error" : `http_${r.status}` } }
        if (body.error?.code !== "rate_limited" || i >= 2) return { status: r.status, body }
        await sleep(61_000)
      }
    },
  }
}
async function app(token, method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, json: await r.json().catch(() => null) }
}

/* ------------------------------------------------------------------------------------------ checks */

const results = []
let failed = 0
function record(profile, check, ok, note) {
  results.push({ profile, check, result: ok ? "pass" : "fail", note: note ?? null })
  if (!ok) { failed++; console.log(`  FAIL ${profile} ${check}: ${note}`) }
}
async function check(profile, name, fn) {
  try { record(profile, name, true, await fn()) } catch (e) { record(profile, name, false, e.message) }
}

// The gateway lists the two knowledge reads under the standard deep-research names (knowledge-tools.ts); every other capability keeps its dotted name with underscores.
const TOOL_ALIASES = { "knowledge.search": "search", "knowledge.fetch": "fetch" }
const toolOf = (name) => TOOL_ALIASES[name] ?? name.replace(/\./g, "_")
const WRITES = JOURNEYS.map((j) => j.name)
const observed = {}
const counts = {}

async function catalogOf(token) {
  const r = await app(token, "GET", "/sedra/agent/capabilities")
  assert(r.status === 200, `capability catalogue ${r.status}`)
  return r.json
}

const RANK = { viewer: 0, operator: 1, manager: 2, owner: 3 }
/** Why a write this connection is not offered must be refused, from the capability catalogue. Returns a problem or null. */
function wrongRefusal(cat, tenantId, name, error) {
  const cap = cat.capabilities.find((c) => c.name === name && !c.platform_only)
  const got = `${error?.code}${error?.details?.reason ? `/${error.details.reason}` : ""} ${error?.message ?? ""}`
  if (!cap) return error?.code === "not_found" ? null : `expected not_found, got ${got}`
  if (cap.human_only) return error?.details?.reason === "human_only" ? null : `expected human_only, got ${got}`
  if (!cat.actor.scopes.includes(cap.scope)) return error?.code === "forbidden" && error.message === `Missing scope ${cap.scope}` ? null : `expected missing scope ${cap.scope}, got ${got}`
  if (cat.actor.scopes.every((s) => s.endsWith(":read"))) return error?.details?.reason === "read_only_connection" ? null : `expected read_only_connection, got ${got}`
  if (RANK[cat.actor.memberships[tenantId]] < Math.max(RANK[cap.min_role], RANK.operator)) return error?.code === "tenant_forbidden" ? null : `expected tenant_forbidden, got ${got}`
  // Website Studio is off by default for every business, so its editing tools are not offered here.
  if (name === "website.editor.apply" || name === "website.design.update") return error?.details?.reason === "website_studio_disabled" ? null : `expected website_studio_disabled, got ${got}`
  return error?.code === "tenant_forbidden" || error?.details?.reason === "missing_permission" ? null : `expected a role or permission refusal, got ${got}`
}

// The business activity feed and its assignments are written by subscribers some time after a change, so they can land
// during a later call. They are ignored except for the memory and office tools, whose own records they are.
const FEED = /^foulad_business_(activity|assignment)$/
// Money writes are proposal-only for every AI connection, whatever the pinned file says. The two exceptions move no money
// and post nothing; a new one is a reviewed change to this list.
const MONEY = /^(payments|finance|accounting)\./
const DIRECT_MONEY_NAMED = { "finance.quotations.save": "a draft quotation", "finance.quotations.lost": "a quotation status" }

async function writeJourney(profile, P, other, s, cred, journey, memo) {
  const { name } = journey
  const diff = (a, b) => changed(a, b).filter((t) => /^(memory|office)\./.test(name) || !FEED.test(t))
  const tool = toolOf(name)
  const args = journey.args(P.fixtures, memo)
  const key = `prof-${rid()}`
  const send = (extra) => s.call(tool, { tenant: P.tenant.handle, ...args, idempotency_key: key, ...extra })
  const auditOf = async (body, status) => {
    if (!body.meta?.request_id) return
    const rows = await auditRows(cred.id, name, body.meta.request_id)
    assert(rows.length === 1, `${rows.length} audit rows for request (expected 1)`)
    assert([].concat(status).includes(rows[0][0]), `audit status ${rows[0][0]}, expected ${status}`)
    assert(rows[0][2].startsWith("mcp"), `audit channel ${rows[0][2]}`)
  }

  const before = await settled()
  const cross = await s.call(tool, { ...args, tenant: other.tenant.handle, idempotency_key: `cross-${rid()}` })
  assert(!cross.body.ok && ["tenant_forbidden", "forbidden"].includes(cross.body.error?.code), `other business: ${cross.body.status} ${cross.body.error?.code}`)
  assert(!diff(before, await fingerprint()).length, "other business: data changed")
  await auditOf(cross.body, "denied")

  const dry = await send({ dry_run: true })
  assert(!dry.body.ok || dry.body.status === "dry_run", `dry run answered ${dry.body.status}`)
  const afterDry = diff(before, await settled())
  assert(!afterDry.length, `dry run changed ${afterDry}`)

  const real = (await send({})).body
  const after = await settled()
  const delta = diff(before, after)
  const outcome = !real.ok ? `refused:${real.error?.code}${real.error?.details?.reason ? `/${real.error.details.reason}` : ""}` : real.status === "pending_approval" ? "approval" : delta.length ? "executed" : "executed:no_business_data_change"
  observed[profile][name] = outcome
  if (MONEY.test(name) && !DIRECT_MONEY_NAMED[name]) assert(!real.ok || real.status === "pending_approval", `money write ran directly (${real.status})`)
  if (!real.ok) assert(!delta.length, `refused (${outcome}) but changed ${delta}`)
  await auditOf(real, real.ok ? real.status : ["denied", "failed"])
  if (real.ok) memo[name] = real.data

  if (real.status === "pending_approval") {
    assert(!delta.length, `proposal changed ${delta}`)
    const rows = await sql(`select status, requested_by_id, tenant_id from foulad_approval_request where id=${q(real.approval_id)}`)
    assert(rows.length === 1 && rows[0][0] === "pending" && rows[0][1] === cred.id && rows[0][2] === P.tenant.id, `approval row ${JSON.stringify(rows)}`)
  }

  const again = (await send({})).body
  const afterReplay = diff(after, await settled())
  assert(!afterReplay.length, `same key again changed ${afterReplay}`)
  if (real.ok) {
    assert(again.ok && again.status === "replayed", `same key again: ${again.status} ${again.error?.code}`)
    assert(again.approval_id === real.approval_id, "same key again: a different approval request")
    await auditOf(again, "replayed")
  } else assert(!again.ok, `same key succeeded after a refusal (${again.status})`)
  if (real.status === "pending_approval") {
    const [[n]] = await sql(`select count(*) from foulad_approval_request where requested_by_id=${q(cred.id)} and capability=${q(name)}`)
    assert(n === "1", `${n} approval requests for one key`)
  }
  if (!RECORD) assert(expected[profile]?.[name] === outcome, `outcome ${outcome}, pinned ${expected[profile]?.[name] ?? "nothing"}`)
  return outcome
}

async function profileRun(profile, P, other) {
  console.log(`\n${profile} (${P.tenant.handle})`)
  observed[profile] = {}
  const sessions = []
  const sessionOf = async (i) => (sessions[i] ??= await session(P.credentials[i].token))
  const s0 = await sessionOf(0)
  const tools = await s0.list()
  const names = new Set(tools.map((t) => t.name))
  const cat = await catalogOf(P.credentials[0].token)
  const usable = cat.capabilities.filter((c) => c.usable)
  const writes = usable.filter((c) => c.action !== "read")
  counts[profile] = { tools: tools.length, read: usable.length - writes.length, write: writes.length }

  await check(profile, "tool list equals Core's usable capabilities", () => {
    const missing = usable.filter((c) => !names.has(toolOf(c.name))).map((c) => c.name)
    assert(!missing.length && tools.length === usable.length + 2, `missing ${missing}; ${tools.length} tools for ${usable.length} capabilities`)
  })
  await check(profile, "every offered write has a journey; write tools are not marked read-only", () => {
    const none = writes.filter((c) => !WRITES.includes(c.name)).map((c) => c.name)
    assert(!none.length, `no journey for ${none}`)
    const wrong = writes.filter((c) => tools.find((t) => t.name === toolOf(c.name))?.annotations?.readOnlyHint !== false).map((c) => c.name)
    assert(!wrong.length, `marked read-only: ${wrong}`)
  })
  await check(profile, "no tool decides an approval", () => {
    const bad = [...names].filter((n) => /approv.*(decide|approve|reject)|^approvals_(decide|approve)/.test(n))
    assert(!bad.length, `${bad}`)
  })

  await check(profile, "every fixture was created", () => {
    assert(!P.fixtures.errors?.length, P.fixtures.errors?.join("; "))
  })

  const memo = {}
  let i = 0
  for (const journey of JOURNEYS) {
    if (!names.has(toolOf(journey.name))) continue
    const n = i++ % P.credentials.length
    await check(profile, journey.name, async () => writeJourney(profile, P, other, await sessionOf(n), P.credentials[n], journey, memo))
  }

  await check(profile, "writes that are not offered are refused and change nothing", async () => {
    const before = await settled()
    const hidden = JOURNEYS.filter((j) => !names.has(toolOf(j.name)))
    const open = []
    let k = 0
    for (const j of hidden) {
      const n = k++ % P.credentials.length
      const r = await (await sessionOf(n)).call(toolOf(j.name), { tenant: P.tenant.handle, ...j.args(P.fixtures, memo), idempotency_key: `hidden-${rid()}` })
      const why = r.body.ok ? "accepted" : wrongRefusal(cat, P.tenant.id, j.name, r.body.error)
      if (why) open.push(`${j.name}: ${why}`)
    }
    assert(!open.length, open.join("; "))
    const d = changed(before, await settled())
    assert(!d.length, `changed ${d}`)
    return `${hidden.length} refused`
  })

  const pending = Object.entries(observed[profile]).filter(([, o]) => o === "approval").map(([n]) => n)
  if (pending.length) {
    await check(profile, "approval: the assistant cannot decide; the owner decides once", async () => {
      const prefer = ["catalog.products.delete", "finance.expenses.create", "payments.offline_methods.set"].find((c) => pending.includes(c)) ?? pending[0]
      const [[id, clientId]] = await sql(`select id, requested_by_id from foulad_approval_request where tenant_id=${q(P.tenant.id)} and capability=${q(prefer)} and status='pending' and requested_by_type='api_client' order by created_at desc limit 1`)
      const cred = P.credentials.find((c) => c.id === clientId)
      const before = await settled()
      const self = await app(cred.token, "POST", `/sedra/app/approvals/${id}/decide`, { decision: "approve" })
      assert([401, 403].includes(self.status), `assistant credential on decide: ${self.status}`)
      assert(!changed(before, await fingerprint()).length, "data changed by the refused decision")
      const ok = await app(P.owner_session, "POST", `/sedra/app/approvals/${id}/decide`, { decision: "approve" })
      assert(ok.status === 200, `owner decision ${ok.status} ${JSON.stringify(ok.json).slice(0, 200)}`)
      const after = await settled()
      const [[status, by, at]] = await sql(`select status, coalesce(decided_by,''), coalesce(decided_at::text,'') from foulad_approval_request where id=${q(id)}`)
      assert(by && at, "decision-maker or time not recorded")
      await app(P.owner_session, "POST", `/sedra/app/approvals/${id}/decide`, { decision: "approve" })
      assert(!changed(after, await settled()).length, "a second decision changed data")
      return `${prefer}: ${status}`
    })
  }
}

// A relative stock change has no natural uniqueness of its own, so only the idempotency key can stop a repeat.
async function concurrency(P) {
  await check("catalogue_inventory", "six simultaneous stock adjustments with one key apply once", async () => {
    const s = await session(P.credentials[15].token)
    const key = `conc-${rid()}`
    const level = async () => Number((await sql(`select l.stocked_quantity from inventory_level l join product_variant_inventory_item v on v.inventory_item_id=l.inventory_item_id where v.variant_id=${q(P.fixtures.variant)} and l.location_id=${q(P.fixtures.location)} and l.deleted_at is null and v.deleted_at is null`))[0][0])
    const start = await level()
    const all = await Promise.all(Array.from({ length: 6 }, () => s.call("inventory_levels_set", { tenant: P.tenant.handle, variant_id: P.fixtures.variant, location_id: P.fixtures.location, adjust_by: 1, idempotency_key: key })))
    await settled()
    const added = (await level()) - start
    assert(added === 1, `stock rose by ${added}; answers: ${all.map((r) => r.body.status ?? r.body.error?.code)}`)
  })
}

async function revoked(P, other) {
  console.log(`\nrevoked (${P.tenant.handle})`)
  observed.revoked = {}
  const cred = P.credentials[0]
  let s
  await check("revoked", "connection works before revocation", async () => {
    s = await session(cred.token)
    assert(s.status === 200, `initialize ${s.status}`)
    const r = await s.call("catalog_categories_create", { tenant: P.tenant.handle, name: "QA before revocation", idempotency_key: `rev-${rid()}` })
    assert(r.body.ok, `write ${r.body.error?.code}`)
  })
  await check("revoked", "after revocation every write is refused on the open session, a new session is refused, nothing changes", async () => {
    const r = await app(P.owner_session, "POST", `/sedra/app/businesses/${P.tenant.handle}/ai/connections/${cred.id}/revoke`, {})
    assert(r.status === 200, `revoke ${r.status}`)
    const before = await settled()
    const open = []
    for (const j of JOURNEYS) {
      const res = await s.call(toolOf(j.name), { tenant: P.tenant.handle, ...j.args(P.fixtures, {}), idempotency_key: `rev-${rid()}` })
      if (res.body.ok || !(res.status === 401 || res.body.error?.code === "unauthenticated")) open.push(`${j.name}: ${res.status} ${res.body.status ?? res.body.error?.code}`)
    }
    assert(!open.length, `accepted after revocation: ${open}`)
    const fresh = await session(cred.token)
    assert(fresh.status === 401, `new session ${fresh.status}`)
    const d = changed(before, await settled())
    assert(!d.length, `changed ${d}`)
    return `${JOURNEYS.length} refused`
  })
}

const P = S.profiles
const only = (process.env.PROFILES || "read_only,catalogue_inventory,operations,finance_proposal_only,restricted_role,revoked,coverage_helper").split(",")
for (const name of only) {
  const other = P[name === "operations" ? "catalogue_inventory" : "operations"]
  if (name === "revoked") await revoked(P.revoked, other)
  else await profileRun(name, P[name], other)
}
if (only.includes("catalogue_inventory")) await concurrency(P.catalogue_inventory)

// A run with any failure records nothing, so a money write that ran directly can never be pinned.
if (RECORD && failed) console.log("\nNot recorded: the run has failures")
else if (RECORD) {
  delete observed.revoked
  fs.writeFileSync(EXPECTED, JSON.stringify(observed, null, 2) + "\n")
}
const passed = results.filter((r) => r.result === "pass").length
console.log(`\n${passed}/${results.length} passed, ${failed} failed, 0 skipped`)
console.log("offered per profile:", JSON.stringify(counts))
for (const [p, o] of Object.entries(observed)) {
  const by = {}
  for (const v of Object.values(o)) by[v.split(/[:/]/)[0]] = (by[v.split(/[:/]/)[0]] ?? 0) + 1
  console.log(`  ${p}: ${JSON.stringify(by)}`)
}
if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ suite: "mcp-profile-acceptance", at: new Date().toISOString(), counts, observed, results }, null, 2))
process.exit(failed ? 1 : 0)
