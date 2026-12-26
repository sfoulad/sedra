/**
 * Scoring across evidence tiers. Three tiers are kept apart and never merged into one pass:
 *   offline      the catalogue run against the in-process stub (registry facts only; no server, no database)
 *   live         the scripted runner against a real local or QA stack (server behaviour; no model)
 *   real_client  a person driving the real assistant, per assistant (chatgpt, claude), verified in the database and audit log
 * Every scenario has one of five statuses per tier: PASSED, FAILED, BLOCKED, UNTESTED, NOT_APPLICABLE.
 *   NOT_APPLICABLE and BLOCKED come from the catalogue (genuinely cannot apply / a feature, provider, fixture or other work is
 *   missing); a result file may only add PASSED, FAILED, or BLOCKED (a fixture could not be built); no file means UNTESTED.
 * A real-client PASS needs BOTH the database/audit verdict (acc-real-<client>.json, written by real-session.mjs) and an
 * evidence row (transcript and screenshot named in the evidence CSV). A verdict without evidence stays UNTESTED.
 */
export const STATUSES = ["PASSED", "FAILED", "BLOCKED", "UNTESTED", "NOT_APPLICABLE"]
export const TIERS = ["offline", "live", "chatgpt", "claude"]

const norm = (s) => ({ pass: "PASSED", fail: "FAILED", blocked: "BLOCKED", not_applicable: "NOT_APPLICABLE" }[s] ?? s)

/** sources: { offline, live, chatgpt, claude }: parsed result files or null. evidence: { chatgpt: Map(id -> row), claude: Map } */
export function scoreCatalogue(catalogue, sources, evidence = {}) {
  const byId = Object.fromEntries(TIERS.map((t) => [t, Object.fromEntries((sources[t]?.results ?? []).map((r) => [r.id, r]))]))
  const rows = []
  for (const s of catalogue.scenarios) {
    const base = s.tiers ?? { offline: "UNTESTED", live: "UNTESTED", real_client: { chatgpt: "UNTESTED", claude: "UNTESTED" } }
    const row = { id: s.id, profile: s.profile, family: s.family, capability: s.capability, real_client_required: !!base.real_client?.required, tiers: {}, notes: {} }
    for (const t of TIERS) {
      const b = t === "offline" || t === "live" ? base[t] : base.real_client?.[t]
      const r = byId[t][s.id]
      let st = b
      if (b === "UNTESTED" && r) st = norm(r.status)
      if (b === "UNTESTED" && !r) st = "UNTESTED"
      if ((t === "chatgpt" || t === "claude") && st === "PASSED" && !evidence[t]?.get(s.id)?.transcript_file) { st = "UNTESTED"; row.notes[t] = "verifier passed but no evidence row (transcript) for this scenario" }
      row.tiers[t] = st
      if (r?.problems?.length) row.notes[t] = r.problems[0]
      if (b === "BLOCKED") row.notes[t] = s.blocked?.reason ?? s.reason
      if (b === "NOT_APPLICABLE") row.notes[t] = s.reason
    }
    rows.push(row)
  }
  return rows
}

export function countByProfile(rows, tier, { requiredOnly = false } = {}) {
  const out = {}
  for (const r of rows) {
    if (requiredOnly && !r.real_client_required) continue
    const p = (out[r.profile] ??= Object.fromEntries(STATUSES.map((x) => [x, 0])))
    p[r.tiers[tier]] = (p[r.tiers[tier]] ?? 0) + 1
  }
  return out
}

/** Scenarios whose real-client outcomes differ between ChatGPT and Claude (both tested), for the explanation section. */
export function differences(rows) {
  return rows.filter((r) => r.tiers.chatgpt !== "UNTESTED" && r.tiers.claude !== "UNTESTED" && r.tiers.chatgpt !== r.tiers.claude)
}

export function parseEvidenceCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return []
  const head = lines[0].split(",").map((h) => h.trim())
  return lines.slice(1).map((l) => {
    const cells = []; let cur = "", q = false
    for (const ch of l) { if (ch === '"') q = !q; else if (ch === "," && !q) { cells.push(cur); cur = "" } else cur += ch }
    cells.push(cur)
    return Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? "").trim()]))
  })
}
