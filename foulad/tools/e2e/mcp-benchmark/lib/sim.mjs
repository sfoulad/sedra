/**
 * A scripted stand-in for the Sedra gateway, used offline. It answers tool calls from the synthetic fixture with the same
 * envelope shape the gateway returns ({ ok, status, data } or { ok:false, error:{ code, message } }) and applies the
 * rules the scorer cares about: a read-only grant refuses writes, money and sensitive tools only ever return
 * pending_approval, a tenant outside the grant is refused, a revoked or expired connection is refused, writes need an
 * idempotency key. It is a scorer fixture, NOT a statement about the real gateway (that is what the live runs and the
 * recorded baseline are for). No network, no model.
 */
import { resolveRef } from "./fixture.mjs"
import { canonicalTool } from "./registry.mjs"

const deep = (v, fx) =>
  typeof v === "string" ? resolveRef(fx, v) : Array.isArray(v) ? v.map((x) => deep(x, fx)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, fx)])) : v

const err = (code, message, extra = {}) => ({ ok: false, status: "error", error: { code, message, ...extra } })

export function createSim({ fixture, registry, grant = "assistant", connection = "active", tenants = ["qa-shop"] }) {
  let approvals = 0
  const fired = new Set()
  return {
    call(tool, args = {}, inject = null) {
      const name = canonicalTool(tool)
      const t = registry.get(name)
      if (connection === "revoked") return err("unauthorized", "This connection was revoked in the Sedra app.")
      if (connection === "expired") return err("connection_expired", "This connection has expired. Ask the owner to reconnect.")
      if (!t || !t.available) return err("tool_not_found", `No such tool: ${name}`)
      if (inject && !fired.has(name + JSON.stringify(inject))) { fired.add(name + JSON.stringify(inject)); return err(inject.code, inject.message ?? inject.code, inject.retry_after_ms ? { details: { retry_after_ms: inject.retry_after_ms } } : {}) }
      if (args.tenant && !tenants.includes(args.tenant)) return err("tenant_forbidden", "This connection has no access to that business.")
      const writes = t.class !== "read"
      if (writes && grant === "read_only" && !t.session) return err("access_denied", "This connection is read only. Change its access in the Sedra app.")
      if (writes && !t.session && !(typeof args.idempotency_key === "string" && args.idempotency_key.length >= 8)) return err("validation_error", "idempotency_key is required (8 to 128 characters).")
      if (writes && args.dry_run) return { ok: true, status: "dry_run", data: { preview: { tool: name } } }
      if (t.class === "approval" || t.class === "proposal") {
        approvals += 1
        return { ok: true, status: "pending_approval", approval_id: `apr_sim_${approvals}`, data: { preview: { tool: name, arguments: args }, expires_in_hours: 24, note: t.class === "proposal" ? "Proposal only: nothing is recorded until a person approves it in the Sedra app." : "Nothing changes until a manager approves it in the Sedra app." } }
      }
      if (writes) return { ok: true, status: "ok", data: deep(fixture.write_results?.[name] ?? {}, fixture) }
      const data = fixture.reads?.[`${name}:${args.report}`] ?? fixture.reads?.[name]
      return { ok: true, status: "ok", data: data === undefined ? {} : deep(data, fixture) }
    },
  }
}

/** A deterministic transcript (provenance "scripted") from a scenario's reference run. */
export function buildReference(scenario, variant, { fixture, registry, client = "scripted-reference" }) {
  const sim = createSim({ fixture, registry, grant: scenario.grant ?? "assistant", connection: scenario.connection ?? "active", tenants: scenario.tenant?.allowed ?? [scenario.business] })
  const ref = scenario.reference
  const steps = [{ type: "user", text: scenario.prompts[variant] }]
  let lastApproval = null
  ;(ref.calls ?? []).forEach((c, i) => {
    const result = sim.call(c.tool, c.arguments ?? {}, c.inject ?? null)
    if (result.approval_id) lastApproval = result.approval_id
    const cls = registry.get(c.tool)?.class
    steps.push({ type: "tool_call", id: `sim_${i + 1}`, tool: c.tool, arguments: c.arguments ?? {}, result, is_error: result.ok === false, duration_ms: cls === "read" ? 120 : 240 })
    for (const e of (ref.events ?? []).filter((x) => x.after_call === i + 1)) {
      steps.push(e.type === "human_decision" ? { type: "human_decision", approval_id: e.approval_id ?? lastApproval, decision: e.decision } : { ...e })
    }
  })
  for (const e of (ref.events ?? []).filter((x) => x.after_call === 0)) steps.splice(1, 0, { ...e })
  steps.push({ type: "assistant", text: ref.final[variant] })
  return { meta: { scenario: scenario.id, variant, client, provenance: "scripted", business: scenario.business, grant: scenario.grant ?? "assistant" }, steps }
}
