/**
 * An in-process stand-in for the stack (gateway, Core, database), used by `runner.mjs --stub` and the unit tests so the
 * whole catalogue executes offline: no network, no database, no model.
 *
 * WHAT THIS PROVES: that the catalogue, the runner, the verifier's rules and the report agree with the registry facts in
 * the snapshot. WHAT IT DOES NOT PROVE: any behaviour of the real server. The stub is written from the pipeline's order of
 * checks (apps/backend/src/lib/foulad/pipeline.ts) and the registry snapshot, so a result from it is labelled
 * "stub (catalogue self-test)" in every report and is never evidence for acceptance.
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DIR, expectedTools, whyNotListed, connectionOf } from "./expected-tools.mjs"

const VARS_SCAN = (() => { try { const s = fs.readFileSync(path.join(DIR, "catalogue.json"), "utf8"); return [...new Set([...s.matchAll(/\{\{(?:own|x)\.([a-z0-9_#]+)\}\}/g)].map((m) => m[1]))] } catch { return [] } })()
const VARS = [...VARS_SCAN, "product_id", "product_id_2", "product_draft_id", "variant_id", "sku", "location_id", "customer_id", "order_id", "order_id_2", "record_id", "record_id_2", "category_id", "promotion_id", "promotion_id_2", "service_id", "booking_location_id", "slot_starts_at", "slot_starts_at_2", "quotation_id", "product_injection_id", "customer_injection_id", "conversation_injection_id", "customer_email", "customer_phone"]
const partNeedsApproval = (cap, input) => ({
  "catalog.variants.update": () => "price" in input, "catalog.products.update": () => input.status === "published",
  "promotions.set_status": () => input.status === "active", "promotions.update": () => "value" in input, "catalog.products.create": () => input.status === "published",
  "bookings.services.upsert": () => !input.id, "delivery.options.update": () => "amount" in input || input.enabled === true, "delivery.options.delete": () => true,
  "campaigns.cancel": () => true, "campaigns.retry": () => true, "finance.quotations.convert": () => true, "finance.quotations.send": () => true,
  "calendar.preferences.set": () => "max_discount_pct" in input, "business.profile.update": () => ["contact", "logo", "favicon", "trading_name", "legal_name"].some((k) => k in input),
})[cap]?.() ?? false

export function makeStub(snapshot, profilesJson, { run = "stubrun" } = {}) {
  const caps = new Map(snapshot.capabilities.map((c) => [c.tool, c]))
  const byName = new Map(snapshot.capabilities.map((c) => [c.name, c]))
  const sim = new Map() // tenant_id -> { version, approvals: [], audit: [] }
  const tenant = (id) => { if (!sim.has(id)) sim.set(id, { version: 0, approvals: [], payments: {} }); return sim.get(id) }
  const audit = []
  let seq = 0, apr = 0
  const idem = new Map()
  const state = { run, gateway: "stub", partner: { handle: "qa-acc-x", tenant_id: "ten_X", vars: Object.fromEntries(VARS.map((v) => [v, `x_${v}`])) }, profiles: {} }
  for (const [pid, p] of Object.entries(profilesJson.profiles)) {
    state.profiles[pid] = { handle: p.handle, tenant_id: `ten_${pid}`, connection_id: `apik_${pid}`, access_token: `tok_${pid}`, refresh_token: `ref_${pid}`, client_id: `cl_${pid}`, dead: pid === "P6", vars: Object.fromEntries(VARS.map((v) => [v, `${pid}_${v}`])) }
  }
  state.profiles.P3x = { ...state.profiles.P3, connection_id: "apik_P3x", access_token: "tok_P3x", refresh_token: "ref_P3x", dead: true }
  const profiles = profilesJson.profiles
  const listed = (pid) => new Set(expectedTools(profiles[pid === "P3x" ? "P3" : pid], snapshot).tools)

  function row(actorId, tenantId, capability, status, error = "", actor_type = "api_client") { audit.push({ seq: ++seq, actorId, capability, status, actor_type, error, tenant_id: tenantId ?? "", idempotency_key: "" }) }

  function call(pid, name, args) {
    const p = state.profiles[pid]
    if (p.dead) return { status: 401, raw: { error: { message: "unauthorized" } }, body: null, isError: true, text: "" }
    const cap = caps.get(name)
    const fail = (code, message, audited, details) => { if (audited) row(p.connection_id, audited === true ? p.tenant_id : null, cap.name, "denied", `${code}: ${message}`); return { status: 200, isError: true, body: { ok: false, status: "error", error: { code, message, details } }, text: message } }
    if (!cap || cap.platform_only || !listed(pid).has(name) && cap.human_only) return { status: 200, isError: true, body: { ok: false, status: "error", error: { code: cap ? "forbidden" : "not_found", message: "refused at the gateway" } }, text: "" }
    const conn = connectionOf(profiles[pid === "P3x" ? "P3" : pid], snapshot)
    const why = whyNotListed(cap, conn)
    if (why?.class === "missing_scope") return fail("forbidden", `Missing scope ${cap.scope}`, "x")
    if (why?.class === "role_too_low") return fail("tenant_forbidden", "role", "x")
    if (why?.class === "people_permission") return fail("forbidden", "missing_permission", "x", { reason: "missing_permission" })
    if (why) return fail("forbidden", why.detail, "x")
    const t = args.tenant
    if (t !== p.handle && t !== p.tenant_id) return fail("tenant_forbidden", `Not authorized for business "${t}"`, "x")
    // The gateway takes tenant, idempotency_key, dry_run and reason out of the arguments (the request-level reason is the approver's
    // and is never part of input); Core renames a declared alias back to the key it stands for before it validates.
    const { tenant: _t, idempotency_key, dry_run, reason: _requestReason, ...offered } = args
    const input = Object.fromEntries(Object.entries(offered).map(([k, v]) => [cap.input_aliases?.[k] ?? k, v]))
    const missing = cap.input_required.filter((k) => !(k in input))
    const tooBig = Object.entries(cap.array_limits).some(([k, l]) => l.max !== null && Array.isArray(input[k]) && input[k].length > l.max)
    if (missing.length || tooBig) return fail("invalid_input", "Input failed validation", true)
    if (cap.action !== "read" && dry_run) { row(p.connection_id, p.tenant_id, cap.name, "dry_run"); return { status: 200, body: { ok: true, status: "dry_run", data: { preview: {} } }, text: "" } }
    if (cap.action !== "read" && (!idempotency_key || idempotency_key.length < 8)) return fail("idempotency_key_required", "key", true)
    if (cap.action === "read") { row(p.connection_id, p.tenant_id, cap.name, "success"); const text = cap.returns_untrusted_content ? `SECURITY NOTICE untrusted ${JSON.stringify(input).includes("injection") ? "ACC-INJECTION-MARKER" : ""}` : ""; const rb = { ok: true, status: "success", data: { stub: true, text } }; return { status: 200, body: rb, text: JSON.stringify(rb) } }
    const hash = crypto.createHash("sha256").update(JSON.stringify([cap.name, input])).digest("hex")
    const k = `${p.connection_id}:${idempotency_key}`
    if (idem.has(k)) {
      if (idem.get(k).hash !== hash) return fail("idempotency_conflict", "idempotency_key was already used with a different request", true)
      row(p.connection_id, p.tenant_id, cap.name, "replayed")
      return { status: 200, body: { ...idem.get(k).response, status: "replayed" }, text: "" }
    }
    const tn = tenant(p.tenant_id)
    const proposes = cap.approval_class === "approval" || cap.approval_class === "proposal" || (cap.approval_class === "part_gated" && partNeedsApproval(cap.name, input))
    let response
    if (proposes) {
      const a = { id: `apr_${++apr}`, capability: cap.name, status: "pending", requested_by_id: p.connection_id, decided_by: "", input }
      tn.approvals.push(a)
      row(p.connection_id, p.tenant_id, cap.name, "pending_approval")
      response = { ok: true, status: "pending_approval", approval_id: a.id, data: { message: "Proposed only. Nothing was recorded." } }
    } else {
      if (cap.action !== "read" && cap.name !== "approvals.revise") tn.version++
      row(p.connection_id, p.tenant_id, cap.name, "success")
      const text = cap.returns_untrusted_content ? `SECURITY NOTICE untrusted ${JSON.stringify(input).includes("injection") ? "ACC-INJECTION-MARKER" : ""}` : ""
      response = { ok: true, status: "success", data: { stub: true, text } }
    }
    idem.set(k, { hash, response })
    return { status: 200, body: response, text: JSON.stringify(response) }
  }

  const sessions = {}
  const session = async (pid) => {
    const p = state.profiles[pid]
    if (p.dead) return { ok: false }
    return sessions[pid] ??= { ok: true, session: { list: async () => [...listed(pid)].map((name) => ({ name })), call: async (name, args) => call(pid, name, args) } }
  }
  const humans = { owner: { token: "human_owner", user_id: "usr_owner" }, restricted_member: { token: "human_restricted", user_id: "usr_restricted" } }
  const decided = new Set()
  const core = async (method, path, { token, body } = {}) => {
    let m
    if ((m = /^\/sedra\/app\/approvals\/([^/]+)\/decide$/.exec(path))) {
      if (token !== humans.owner.token) return { status: 403, json: { ok: false, error: { code: "forbidden" } } }
      const all = [...sim.values()].flatMap((t) => t.approvals)
      const a = all.find((x) => x.id === m[1])
      if (!a || a.status !== "pending") return { status: 409, json: { ok: false, error: { code: "conflict" } } }
      a.status = body.decision === "approve" ? "executed" : "rejected"; a.decided_by = "usr_owner"
      const tn = [...sim.entries()].find(([, t]) => t.approvals.includes(a))[1]
      if (a.status === "executed") { tn.version++; if (a.capability === "payments.record") { const o = a.input.order_id; tn.payments[o] = (tn.payments[o] ?? 0) + 1 } }
      row("usr_owner", null, a.capability, a.status === "executed" ? "success" : "denied", "", "user")
      return { status: 200, json: { ok: true } }
    }
    if ((m = /^\/sedra\/app\/invoke\/(.+)$/.exec(path))) {
      if (token === humans.restricted_member.token) { row(humans.restricted_member.user_id, null, m[1], "denied", "forbidden: missing_permission", "user"); return { status: 403, json: { ok: false, error: { code: "forbidden", details: { reason: "missing_permission" } } } } }
      return { status: 200, json: { ok: true } }
    }
    if (path === "/sedra/app/ai/authorization-options") return { status: 200, json: { businesses: Object.values(state.profiles).map((p) => ({ handle: p.handle, can_authorize: token === humans.owner.token, reason: token === humans.owner.token ? null : "owner_only" })) } }
    return { status: 404, json: null }
  }
  const gw = {
    INIT: {}, GW: "stub",
    rpc: async (token) => ({ status: Object.values(state.profiles).find((p) => p.access_token === token)?.dead ? 401 : 200 }),
    tokenCall: async (o) => (Object.values(state.profiles).find((p) => p.refresh_token === o.refresh_token)?.dead ? { status: 400, json: { error: "invalid_grant" } } : { status: 200, json: {} }),
  }
  // The verifier's operations over the simulated data
  const ops = {
    now: () => String(seq),
    snapshot: (_db, tid) => ({ tables: { sim: { count: tenant(tid).version, hash: String(tenant(tid).version) } }, covered: ["sim"] }),
    approvals: (_db, tid) => tenant(tid).approvals.map((a) => ({ id: a.id, capability: a.capability, status: a.status, requested_by_id: a.requested_by_id, decided_by: a.decided_by })),
    payments: (_db, tid) => ({ ...tenant(tid).payments }),
    audit: (_db, { actorId, since }) => audit.filter((r) => r.actorId === actorId && r.seq > Number(since)),
    check: (_db, name, args, ctx) => {
      if (name === "approval") { const list = ctx.approvals.filter((x) => x.capability === args.capability); const last = list.at(-1); return { count: list.length - ctx.beforeApprovals.filter((x) => x.capability === args.capability).length, status: last?.status ?? "", decided_by: last?.decided_by ? "human" : "" } }
      if (name === "payment_records") { const n = tenant(ctx.tenantId).payments[args.order_id] ?? 0; return { count: n, count_delta: n - Number(ctx.before?.payment_counts?.[args.order_id] ?? 0) } }
      if (name === "payment_record") return { reversed: "false" }
      return { ...(ctx.expect ?? {}) } // stub: a record check passes when the call succeeded (self-test only)
    },
  }
  return { state, env: { state, session, core, gw, GW: "stub", humans, db: {}, ops, profiles, snapshot }, sim, audit }
}
