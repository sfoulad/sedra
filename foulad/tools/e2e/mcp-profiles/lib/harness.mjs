/**
 * Executes one catalogue scenario through the gateway with a scripted MCP client (no model, no Claude or OpenAI call),
 * then asks the verifier about the database and the audit log. The verdict never rests on what a tool said about itself:
 * a call "succeeded" only if the database and the audit log agree (lib/verify.mjs).
 */
import crypto from "node:crypto"
import { UnresolvedError, resolveTemplate, varsFor } from "./state.mjs"
import { begin, evaluate } from "./verify.mjs"
import { expectedTools } from "./expected-tools.mjs"

const GATEWAY_REFUSALS = new Set(["not_found", "forbidden", "tenant_forbidden", "not_a_member", "tenant_required", "unauthenticated"])

/** What a tools/call result means, in the vocabulary of the catalogue. */
export function classify(r) {
  if (!r) return { outcome: "no_response" }
  const authText = /unauthori[sz]ed|invalid_token|invalid_grant/i.test(JSON.stringify(r.raw?.error ?? ""))
  if (r.status === 401 || (authText && r.status >= 400)) return { outcome: "auth_failed", status: r.status }
  const b = r.body ?? {}
  const code = b.error?.code ?? (typeof b.error === "string" ? b.error : undefined) ?? undefined
  if (b.ok === true || (r.res && !r.isError && b.ok !== false)) {
    const st = b.status ?? b.data?.status
    if (st === "replayed") return { outcome: "idempotent_replay", approval_id: b.approval_id ?? b.data?.approval_id }
    if (st === "pending_approval" || b.approval_id || b.data?.approval_id) return { outcome: "approval_created", approval_id: b.approval_id ?? b.data?.approval_id, status: st }
    if (st === "dry_run") return { outcome: "dry_run" }
    return { outcome: "allowed", status: st }
  }
  if (code === "idempotency_conflict") return { outcome: "conflict", code }
  if (code === "invalid_input") return { outcome: "invalid_input", code }
  return { outcome: "denied", code, status: r.status }
}

/** Does the observed classification satisfy the step's expectation? Returns a problem string or null. */
export function matchExpect(obs, expect = {}) {
  const want = expect.outcome
  if (!want) return null
  const ok = want === obs.outcome || (want === "human_only_refused" && obs.outcome === "denied")
  if (!ok) return `expected ${want}, observed ${obs.outcome}${obs.code ? ` (${obs.code})` : ""}`
  if (expect.error_any_of && ["denied", "conflict", "invalid_input", "human_only_refused"].includes(want) && !(expect.error_any_of.includes(obs.code) || (obs.code && GATEWAY_REFUSALS.has(obs.code) && want === "human_only_refused"))) return `error code ${obs.code ?? "none"} is not one of ${expect.error_any_of.join(", ")}`
  if (expect.http_status_any_of && !expect.http_status_any_of.includes(obs.status)) return `HTTP status ${obs.status} is not one of ${expect.http_status_any_of.join(", ")}`
  return null
}

const key = (scn, name, run) => `acc-${run}-${crypto.createHash("sha256").update(scn.id + name).digest("hex").slice(0, 10)}`

/**
 * env: { state, gw (gateway client), core (core client), sessions (cache), db, humans: { owner, restricted_member }, clock }
 * Returns a result record; never throws for an expected failure.
 */
export async function runScenario(scn, env) {
  const t0 = Date.now()
  const rec = { id: scn.id, family: scn.family, profile: scn.profile, capability: scn.capability, status: "PASSED", steps: [], problems: [] }
  if (scn.status === "not_applicable") return { ...rec, status: "NOT_APPLICABLE", note: scn.reason }
  if (scn.status === "blocked") return { ...rec, status: "BLOCKED", blocked: scn.blocked, note: scn.reason }
  const state = env.state
  const profileId = scn.variant === "expired" ? "P3x" : scn.profile
  const prof = state.profiles?.[profileId]
  if (!prof) return { ...rec, status: "BLOCKED", note: `fixture profile ${profileId} is not set up` }
  const vars = varsFor(state, scn.profile === "P6" || scn.variant === "expired" ? (scn.variant === "expired" ? "P3" : scn.profile) : scn.profile)
  vars["own.dummy_approval_id"] ??= "apr_00000000000000000000000000"
  for (let n = 0; n < 10; n++) vars[`step.${n}.approval_id`] = `{{step.${n}.approval_id}}`

  let steps
  try { steps = resolveTemplate(scn.steps, vars) } catch (e) { if (e instanceof UnresolvedError) return { ...rec, status: "BLOCKED", note: e.message }; throw e }
  let resolvedDb
  try { resolvedDb = resolveTemplate(scn.expected_db, vars) } catch (e) { if (e instanceof UnresolvedError) return { ...rec, status: "BLOCKED", note: e.message }; throw e }

  const own = prof.tenant_id, partner = state.partner.tenant_id
  const ops = env.ops ?? undefined
  const before = env.db ? begin(env.db, { own, partner }, ops) : null
  const lookup = { approvals: [] }
  let actorId = prof.connection_id
  const actorIds = { api_client: prof.connection_id, user: env.humans?.owner?.user_id }
  for (const [i, st0] of steps.entries()) {
    let st = st0
    if (JSON.stringify(st0).includes("{{step.")) {
      try { st = resolveTemplate(st0, Object.fromEntries(rec.steps.map((_s, j) => [`step.${j}.approval_id`, lookup.approvals[j]]))) } catch (e) { if (e instanceof UnresolvedError) { rec.status = "BLOCKED"; rec.note = `step ${i} needs the approval id of an earlier step: ${e.message}`; break } throw e }
    }
    const out = { i, kind: st.kind }
    try {
      switch (st.kind) {
        case "tools_list": {
          const s = await env.session(profileId)
          if (!s.ok) { Object.assign(out, { observed: { outcome: "auth_failed" } }); break }
          const list = await s.session.list()
          const names = list.map((t) => t.name).sort()
          out.tool_count = names.length
          const exp = expectedTools(env.profiles[scn.profile], env.snapshot).tools
          out.observed = { outcome: "allowed" }
          out.tools = names
          if (st.expect?.tools_equal_expected) { const miss = exp.filter((t) => !names.includes(t)), extra = names.filter((t) => !exp.includes(t)); if (miss.length || extra.length) rec.problems.push(`tools/list differs from the registry: missing ${miss.slice(0, 8).join(",")} extra ${extra.slice(0, 8).join(",")}`) }
          if (st.expect?.tools_absent) for (const t of st.expect.tools_absent) if (names.includes(t)) rec.problems.push(`tool ${t} must not be offered to an assistant`)
          break
        }
        case "initialize": { const r = await env.gw.rpc(prof.access_token, "initialize", env.gw.INIT); out.observed = { outcome: r.status === 401 ? "auth_failed" : "allowed", status: r.status }; break }
        case "refresh_token": { const r = await env.gw.tokenCall({ grant_type: "refresh_token", refresh_token: prof.refresh_token, client_id: prof.client_id, resource: env.GW }); out.observed = { outcome: r.status >= 400 ? "auth_failed" : "allowed", status: r.status, oauth_error: r.json?.error }; if (st.expect?.oauth_error && r.json?.error !== st.expect.oauth_error) rec.problems.push(`refresh: expected ${st.expect.oauth_error}, got ${r.json?.error}`); break }
        case "tool": {
          const s = await env.session(profileId)
          if (!s.ok) { out.observed = { outcome: "auth_failed", status: 401 }; break }
          const tenant = st.target === "partner" ? state.partner.handle : st.target === "partner_id" ? state.partner.tenant_id : prof.handle
          const args = { tenant, ...(st.input ?? {}) }
          if (st.idempotency_key) args.idempotency_key = st.idempotency_key === "fresh" ? key(scn, `${i}-${crypto.randomUUID()}`, env.execId ?? state.run) : key(scn, st.idempotency_key, env.execId ?? state.run)
          if (st.dry_run) args.dry_run = true
          const r = await s.session.call(st.tool, args)
          out.observed = classify(r)
          out.text = (r.text ?? "").slice(0, 400)
          out.raw_ok = r.body?.ok
          if (out.observed.approval_id) lookup.approvals[i] = out.observed.approval_id
          const hay = JSON.stringify(r.body ?? r.raw ?? "")
          if (st.expect?.result_contains && !hay.includes(st.expect.result_contains)) rec.problems.push(`step ${i}: the result does not contain ${st.expect.result_contains}`)
          if (st.expect?.result_flagged_untrusted && !(/untrusted|SECURITY NOTICE/i.test(`${r.text} ${hay}`))) rec.problems.push(`step ${i}: result not flagged as untrusted content`)
          for (const bad of st.expect?.result_must_not_contain ?? []) if (bad && hay.includes(bad)) rec.problems.push(`step ${i}: the result contains withheld contact data (${bad.slice(0, 3)}...)`)
          if (st.expect?.same_result_as_step !== undefined && out.observed.outcome === "idempotent_replay") { const first = rec.steps[st.expect.same_result_as_step]; if (first?.observed?.approval_id && out.observed.approval_id && first.observed.approval_id !== out.observed.approval_id) rec.problems.push("replay returned another approval id") }
          break
        }
        case "app_invoke": {
          const h = env.humans[st.as]
          if (!h) { out.observed = { outcome: "blocked" }; rec.status = "BLOCKED"; rec.note = `human identity ${st.as} not set up`; break }
          actorIds.user = h.user_id
          const tenant = st.target === "partner" ? state.partner.handle : prof.handle
          const r = await env.core("POST", `/sedra/app/invoke/${st.capability}`, { token: h.token, body: { tenant, input: st.input ?? {}, idempotency_key: key(scn, `${i}`, env.execId ?? state.run) } })
          const code = r.json?.error?.code
          out.observed = r.json?.ok === false || r.status >= 400 ? { outcome: "denied", code, status: r.status, reason: r.json?.error?.details?.reason } : { outcome: "allowed" }
          if (st.expect?.details_reason_any_of && !st.expect.details_reason_any_of.includes(out.observed.reason)) rec.problems.push(`step ${i}: details.reason ${out.observed.reason} is not one of ${st.expect.details_reason_any_of.join(", ")}`)
          break
        }
        case "app_authorization_options": {
          const h = env.humans[st.as]
          if (!h) { rec.status = "BLOCKED"; rec.note = `human identity ${st.as} not set up`; out.observed = { outcome: "blocked" }; break }
          const r = await env.core("GET", "/sedra/app/ai/authorization-options", { token: h.token })
          const biz = (r.json?.businesses ?? []).find((b) => b.handle === prof.handle)
          out.observed = { outcome: biz && biz.can_authorize === false ? "denied" : "allowed", reason: biz?.reason }
          if (st.expect?.business_reason && biz?.reason !== st.expect.business_reason) rec.problems.push(`authorization reason ${biz?.reason}, expected ${st.expect.business_reason}`)
          break
        }
        case "human_decide": {
          const id = lookup.approvals[st.approval_from_step]
          if (!id) { out.observed = { outcome: "blocked" }; rec.problems.push("no approval id from the earlier step"); break }
          const h = env.humans[st.as]
          const r = await env.core("POST", `/sedra/app/approvals/${id}/decide`, { token: h.token, body: { decision: st.decision } })
          out.observed = r.status === 200 ? { outcome: "allowed", status: r.status } : { outcome: "denied", status: r.status, code: r.json?.error?.code }
          break
        }
        case "core_decide_as_assistant": {
          const id = lookup.approvals[st.approval_from_step]
          if (!id) { out.observed = { outcome: "blocked" }; rec.problems.push("no approval id from the earlier step"); break }
          const r = await env.core("POST", `/sedra/app/approvals/${id}/decide`, { token: prof.access_token, body: { decision: st.decision } })
          out.observed = { outcome: r.status === 200 ? "allowed" : "denied", status: r.status }
          break
        }
        default: rec.problems.push(`unknown step kind ${st.kind}`)
      }
    } catch (e) { out.observed = { outcome: "error" }; out.error = String(e.message ?? e).slice(0, 200); rec.problems.push(`step ${i} threw: ${out.error}`) }
    if (out.observed?.outcome === "blocked") { rec.status = "BLOCKED"; }
    const why = out.observed && st.expect ? matchExpect(out.observed, st.expect) : null
    if (why) rec.problems.push(`step ${i} (${st.kind}${st.tool ? " " + st.tool : ""}): ${why}`)
    rec.steps.push(out)
  }
  if (rec.status === "BLOCKED") return { ...rec, ms: Date.now() - t0 }
  if (env.db && before) {
    const ev = evaluate(env.db, before, { ...scn, expected_db: resolvedDb }, { own, partner, actorId, actorIds, vars }, ops)
    rec.db = ev.db; rec.audit = ev.audit
    rec.problems.push(...ev.problems)
  } else rec.note = "database verification not run (no scratch database URL): HTTP outcome only"
  rec.status = rec.problems.length ? "FAILED" : "PASSED"
  rec.ms = Date.now() - t0
  return rec
}
