#!/usr/bin/env node
/**
 * Synthetic acceptance fixtures: six profile businesses (qa-acc-p1..p6), one coverage helper (qa-acc-pa) and one partner
 * business (qa-acc-x) for cross-business isolation. LOCAL STACK ONLY (loopback guard + write guard); never a permanent QA
 * business, never a real business, no real provider, no payments.
 *
 *   node fixtures.mjs setup      # idempotent: re-running reuses what exists and re-issues connections
 *   node fixtures.mjs status     # what exists (no secrets printed)
 *   node fixtures.mjs reset      # idempotent reset: reject open approvals, revoke connections, new run id, rebuild data and connections
 *   node fixtures.mjs setup --business qa-sedra-app-1 --partner qa-market   # ONE permanent QA business for all six profiles
 *   node fixtures.mjs teardown   # revoke connections, reject open approvals, remove the members; optional purge
 *   node fixtures.mjs connect-guide P3   # how the owner connects real ChatGPT / Claude to a profile
 *
 * env: BASE_URL (default http://localhost:9000), GATEWAY (default http://localhost:8790), DEV_AUTH_SECRET (developer
 *      sign-in), ACC_SUPER (platform admin email for the dev session), ACC_DB_URL (scratch DB, local only: used for the
 *      expired variant and for the optional purge), ACC_STATE (state file outside the repo, mode 0600).
 *
 * UNVERIFIED seams (need a live run; the runner reports a scenario as blocked rather than guessing): whether a
 * dev-session owner of a test_business tenant may authorize a connection on a non-permanent QA business (qa-scope.ts), the
 * response shape used to read seeded ids, and the entitlement keys for ai_integrations.
 */
import fs from "node:fs"
import crypto from "node:crypto"
import { DIR, loadProfiles } from "./lib/expected-tools.mjs"
import { DEFAULT_STATE, loadState, saveState, resolveTemplate, varsFor, UnresolvedError } from "./lib/state.mjs"
import { openDb, lit } from "./lib/verify.mjs"
import { assertLocalTargets, coreClient, gatewayClient, rid } from "../lib/mcp-client.mjs"
import { installWriteGuard, allowCreatedBusiness, REAL_BUSINESSES, PERMANENT_QA_BUSINESSES, isPermanentQaBusiness } from "../qa-allowlist.mjs"
import { suiteEmail } from "../lib/qa-suite.mjs"
import { runPlan } from "./lib/seed.mjs"

const cmd = process.argv[2] ?? "status"
const argv = process.argv.slice(2)
const flag = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined }
/** --business qa-sedra-app-1 [--partner qa-market]: ONE permanent QA business carries all six connection profiles (QA credentials may only be seated on permanent QA businesses). */
const SHARED = flag("business") ?? null
const SHARED_PARTNER = flag("partner") ?? null
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const GW = (process.env.GATEWAY || "http://localhost:8790").replace(/\/$/, "")
const SECRET = process.env.DEV_AUTH_SECRET
const SUPER = process.env.ACC_SUPER || "qa-sedra-suite-accprof-admin@example.com"
const REDIRECT = "http://127.0.0.1:8976/callback"
const P = loadProfiles()
const inputs = JSON.parse(fs.readFileSync(`${DIR}/inputs.json`, "utf8"))

if (cmd === "connect-guide") { guide(process.argv[3]); process.exit(0) }
assertLocalTargets(GW, BASE)
installWriteGuard({ base: BASE, also: [GW] })
const core = coreClient(BASE)
const gw = gatewayClient(GW)
if (SHARED) {
  for (const h of [SHARED, SHARED_PARTNER]) if (!h || !isPermanentQaBusiness(h) || REAL_BUSINESSES.includes(h)) throw new Error(`refusing --business/--partner ${h}: only a permanent QA business (qa-shop, qa-market, qa-sedra-app-1) and never a real business`)
  if (SHARED === SHARED_PARTNER) throw new Error("--business and --partner must differ")
  for (const p of Object.values(P.profiles)) p.handle = SHARED
  P.businesses.partner = { ...P.businesses.partner, handle: SHARED_PARTNER }
} else {
  for (const h of [...Object.values(P.profiles).map((p) => p.handle), P.businesses.partner.handle]) {
    if (REAL_BUSINESSES.includes(h) || PERMANENT_QA_BUSINESSES.includes(h) || !/^qa-acc-[a-z0-9]+$/.test(h)) throw new Error(`refusing handle ${h}: only qa-acc-* synthetic businesses`)
  }
}

function guide(pid) {
  const p = P.profiles[pid]
  if (!p) { console.log(`usage: fixtures.mjs connect-guide <${Object.keys(P.profiles).join("|")}>`); return }
  console.log(`Profile ${pid} (${p.title})\n  business: ${p.handle} (a synthetic QA business on YOUR LOCAL or QA stack; never a real business)\n  access: ${p.access}\n  scopes to tick on the consent page: ${Array.isArray(p.scopes) ? p.scopes.join(", ") : "the preset of the access level"}\n  1. Run: node fixtures.mjs setup, then expose the local gateway to the client you test (the owner decides how; nothing here opens a tunnel).\n  2. In ChatGPT or Claude add the Sedra MCP server at ${GW}/mcp as a custom connector.\n  3. Sign in as the profile's owner (state file: owners[${pid}].email; sign in with the QA email code), pick the business ${p.handle}, the access above and exactly the scopes above, then approve.\n  4. Start a scenario: node real-session.mjs begin <scenario id>; run the prompt in the client; node real-session.mjs end.\nThe six profiles are separate connections: connect each one in its own conversation.`)
}

const state = loadState() ?? { run: rid(), created_at: new Date().toISOString(), profiles: {}, partner: {}, people: {}, owners: {} }
const save = () => saveState(state)

async function devSession(email) {
  const r = await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } })
  if (!r.json?.access_token) throw new Error(`developer sign-in failed for ${email}: ${r.status}`)
  return r.json
}

async function ensureTenant(p, admin) {
  if (SHARED) { const me = await core("GET", `/sedra/app/admin/tenants?q=${p.handle}`, { token: admin }); const f = (me.json?.tenants ?? []).find((x) => x.handle === p.handle); if (!f) throw new Error(`permanent QA business ${p.handle} not found on this stack`); return f.id }
  const body = { handle: p.handle, name: `Acceptance ${p.handle}`, mode: "single", default_locale: "en", test_business: true }
  const r = await core("POST", "/sedra/app/admin/tenants", { token: admin, body })
  const t = r.json?.tenant ?? r.json
  if (t?.id) return t.id
  const ex = await core("GET", `/sedra/app/admin/tenants?q=${p.handle}`, { token: admin })
  const found = (ex.json?.tenants ?? []).find((x) => x.handle === p.handle)
  if (!found) throw new Error(`tenant ${p.handle}: create ${r.status} ${JSON.stringify(r.json?.error ?? "").slice(0, 160)}`)
  return found.id
}

async function ensureOwner(handle, tenantId, admin, key) {
  const email = suiteEmail("accprof", key, state.run)
  const have = state.owners[key]
  if (have?.token) { const me = await core("GET", "/sedra/app/me", { token: have.token }); if (me.status === 200) return have }
  const inv = await core("POST", "/sedra/app/invoke/team.invitations.create", { token: admin, body: { tenant: handle, input: { email, role: "owner" }, idempotency_key: `acc-inv-${key}-${state.run}` } })
  if (inv.status !== 200 && inv.json?.error?.code !== "conflict") throw new Error(`invite owner of ${handle}: ${inv.status} ${JSON.stringify(inv.json?.error ?? "").slice(0, 160)}`)
  const s = await devSession(email)
  const me = await core("GET", "/sedra/app/me", { token: s.access_token })
  const b = me.json?.businesses?.find((x) => x.handle === handle)
  if (b?.role !== "owner") throw new Error(`${email} is not an owner of ${handle}`)
  return (state.owners[key] = { email, token: s.access_token, user_id: me.json.user.id, tenant_id: tenantId })
}

const unwrap = (r) => r.json?.data ?? r.json?.result ?? r.json
async function seed(pid, p, owner) {
  const st = state.profiles[pid]
  const failures = await runPlan({ core, owner, handle: p.handle, run: `${state.run}s${pid.toLowerCase()}`, vars: st.vars, log: (m) => console.log(`  seed ${m}`) })
  st.vars.customer_email = `omar-${state.run}s${pid.toLowerCase()}@acceptance.example.com`
  st.vars.customer_phone = "+97300000001"
  st.seed_failures = failures
  console.log(`  seeded ${Object.keys(st.vars).length} variables, ${failures.length} problem(s)`)
}

async function connect(pid, p, owner) {
  const reg = await gw.register(REDIRECT, `acc-${pid}`)
  const clientId = reg.json?.client_id
  if (!clientId) throw new Error(`client registration ${reg.status}`)
  const c = await gw.oauthConnect({ core, secret: SECRET, email: owner.email, tenantId: owner.tenant_id, access: p.access, scopes: Array.isArray(p.scopes) ? p.scopes : "all", days: "1", redirect: REDIRECT, clientId })
  return { access_token: c.access, refresh_token: c.refresh, client_id: clientId }
}

async function setup() {
  if (!SECRET) throw new Error("DEV_AUTH_SECRET is required (local developer sign-in)")
  const admin = (await devSession(SUPER)).access_token
  for (const [pid, p] of Object.entries(P.profiles)) {
    console.log(`profile ${pid} ${p.handle}`)
    const tenantId = await ensureTenant(p, admin)
    allowCreatedBusiness(p.handle); allowCreatedBusiness(tenantId)
    for (const m of p.modules ?? []) await core("POST", `/sedra/app/businesses/${p.handle}/modules/${m}`, { token: admin, body: { enabled: true } })
    await core("POST", `/sedra/app/admin/tenants/${tenantId}/entitlements`, { token: admin, body: { override: { key: "features.ai_integrations", value: true, reason: "acceptance fixture", expires_at: new Date(Date.now() + 7 * 864e5).toISOString() } } })
    const owner = await ensureOwner(p.handle, tenantId, admin, pid.toLowerCase())
    if (cmd === "reset") state.profiles[pid] = { ...(state.profiles[pid] ?? {}), vars: {} }
    state.profiles[pid] = { ...(state.profiles[pid] ?? {}), handle: p.handle, tenant_id: tenantId, vars: state.profiles[pid]?.vars ?? {} }
    if (cmd === "reset" || !state.profiles[pid].vars.category_id) await seed(pid, p, owner)
    try {
      const conn = await connect(pid, p, owner)
      Object.assign(state.profiles[pid], conn)
      const me = await core("GET", `/sedra/app/businesses/${p.handle}/ai/connections`, { token: owner.token })
      const list = me.json?.connections ?? me.json?.items ?? []
      state.profiles[pid].connection_id = list.find((x) => !x.revoked_at)?.id ?? list[0]?.id
      if (pid === "P6") { await core("POST", `/sedra/app/businesses/${p.handle}/ai/connections/${state.profiles[pid].connection_id}/revoke`, { token: owner.token }); state.profiles[pid].revoked = true }
    } catch (e) { console.log(`  connection for ${pid} not issued: ${e.message} (scenarios of this profile will report blocked)`); state.profiles[pid].connect_error = String(e.message).slice(0, 200) }
    if (p.restricted_member) state.people.restricted_member = await ensureRestricted(p, owner, admin)
    save()
  }
  // partner business for cross-business checks
  const x = P.businesses.partner
  const xid = await ensureTenant(x, admin)
  allowCreatedBusiness(x.handle); allowCreatedBusiness(xid)
  const xo = await ensureOwner(x.handle, xid, admin, "x")
  state.partner = { handle: x.handle, tenant_id: xid, vars: state.partner.vars ?? {} }
  state.people.owner = { token: xo.token, user_id: xo.user_id }
  // the human owner used by the runner to decide approvals: the owner of each profile business decides its own approvals
  state.people.owners = Object.fromEntries(Object.keys(P.profiles).map((k) => [k, state.owners[k.toLowerCase()]?.user_id]))
  // expired variant: a second connection of P3 moved into the past with the scratch database
  if (process.env.ACC_DB_URL && state.profiles.P3?.access_token) {
    try {
      const owner = state.owners.p3
      const c2 = await connect("P3", P.profiles.P3, owner)
      const db = openDb(process.env.ACC_DB_URL)
      const list = (await core("GET", `/sedra/app/businesses/${P.profiles.P3.handle}/ai/connections`, { token: owner.token })).json?.connections ?? []
      const id = list.map((x) => x.id).find((i) => i !== state.profiles.P3.connection_id)
      if (id) { db.run(`update foulad_api_client set expires_at = now() - interval '1 hour' where id = ${lit(id)}`); state.profiles.P3x = { ...state.profiles.P3, ...c2, connection_id: id } }
    } catch (e) { console.log(`  expired variant not made: ${e.message}`) }
  }
  save()
  console.log(`state written to ${DEFAULT_STATE} (outside the repository, mode 0600)`)
}

async function ensureRestricted(p, owner, admin) {
  const email = suiteEmail("accprof", "restricted", state.run)
  await core("POST", "/sedra/app/invoke/team.invitations.create", { token: owner.token, body: { tenant: p.handle, input: { email, role: p.restricted_member.role }, idempotency_key: `acc-inv-r-${state.run}` } })
  const s = await devSession(email)
  const me = await core("GET", "/sedra/app/me", { token: s.access_token })
  const members = (await core("POST", "/sedra/app/invoke/team.members.list", { token: owner.token, body: { tenant: p.handle, input: {} } })).json
  const m = (unwrap({ json: members })?.members ?? unwrap({ json: members }) ?? []).find?.((x) => x.user_id === me.json?.user?.id || x.actor_id === me.json?.user?.id)
  for (const [perm, allowed] of Object.entries(p.restricted_member.permissions)) {
    if (m?.id) await core("POST", "/sedra/app/invoke/team.permissions.set", { token: owner.token, body: { tenant: p.handle, input: { member_id: m.id, permission: perm, allowed }, idempotency_key: `acc-perm-${perm}-${state.run}` } })
  }
  return { token: s.access_token, user_id: me.json?.user?.id, email }
}

/** Idempotent reset: rejects every open approval, revokes live connections, starts a new run id and rebuilds the data and the connections. */
async function resetEnvironment() {
  const old = loadState()
  if (old) { state.owners = old.owners ?? {}; await teardown({ keepState: true }) }
  state.profiles = {}
  await setup()
}

async function teardown({ keepState = false } = {}) {
  const s = loadState()
  if (!s) { console.log("nothing to tear down"); return }
  const admin = SECRET ? (await devSession(SUPER)).access_token : null
  for (const [pid, p] of Object.entries(s.profiles ?? {})) {
    const owner = s.owners?.[pid.toLowerCase()]
    allowCreatedBusiness(p.handle); allowCreatedBusiness(p.tenant_id)
    if (!owner) continue
    const conns = (await core("GET", `/sedra/app/businesses/${p.handle}/ai/connections`, { token: owner.token })).json?.connections ?? []
    for (const c of conns.filter((x) => !x.revoked_at)) await core("POST", `/sedra/app/businesses/${p.handle}/ai/connections/${c.id}/revoke`, { token: owner.token })
    const open = (await core("GET", `/sedra/app/businesses/${p.handle}/approvals?status=pending`, { token: owner.token })).json?.approvals ?? []
    for (const a of open) await core("POST", `/sedra/app/approvals/${a.id}/decide`, { token: owner.token, body: { decision: "reject" } })
    console.log(`  ${p.handle}: connections revoked, ${open.length} approval(s) rejected`)
  }
  // There is no admin tenant delete: the businesses stay (test_business, so reports exclude them) and are suspended when the API allows it.
  // permanent QA businesses are never suspended; the synthetic ones are, when the API allows it
  if (admin && !SHARED && !keepState) for (const p of Object.values(s.profiles ?? {})) await core("POST", `/sedra/app/admin/tenants/${p.tenant_id}`, { token: admin, body: { status: "suspended" } })
  if (process.argv.includes("--purge") && process.env.ACC_DB_URL) {
    const db = openDb(process.env.ACC_DB_URL)   // refuses anything but a local scratch database
    for (const p of Object.values(s.profiles ?? {})) db.run(`delete from foulad_audit_log where tenant_id = ${lit(p.tenant_id)}; delete from foulad_idempotency_record where tenant_id = ${lit(p.tenant_id)}`)
    console.log("  audit and idempotency rows of the synthetic businesses purged from the local scratch database")
  }
  if (!keepState) { fs.rmSync(DEFAULT_STATE, { force: true }); console.log("state file removed") }
}

if (cmd === "setup") await setup()
else if (cmd === "reset") { state.run = rid(); await resetEnvironment() }
else if (cmd === "teardown") await teardown()
else if (cmd === "status") {
  const s = loadState()
  if (!s) console.log("no fixture state")
  else for (const [pid, p] of Object.entries(s.profiles)) console.log(`${pid} ${p.handle} tenant=${p.tenant_id} connection=${p.connection_id ?? "none"}${p.connect_error ? " ERROR " + p.connect_error : ""}${p.revoked ? " revoked" : ""}`)
} else { console.error("usage: fixtures.mjs setup|status|teardown|connect-guide <P>"); process.exit(2) }
