/** Aggregation and the markdown report. Scripted, recorded-local and live-manual results are never mixed. */
import { loadUiChecklist } from "./catalogue.mjs"

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null)
const r3 = (x) => (x === null || x === undefined ? null : Math.round(x * 1000) / 1000)

export const METRICS = ["tool_selection", "arguments", "completion", "financial_accuracy", "approval_correctness", "tenant_isolation", "error_recovery"]

export function aggregate(results, scenarios) {
  const groups = new Map()
  for (const r of results) {
    const k = `${r.client}|${r.provenance}`
    if (!groups.has(k)) groups.set(k, { client: r.client, provenance: r.provenance, results: [] })
    groups.get(k).results.push(r)
  }
  return [...groups.values()].map((g) => {
    const rs = g.results
    const metric = {}
    for (const m of METRICS) metric[m] = r3(mean(rs.filter((r) => r.dimensions[m].applicable).map((r) => r.dimensions[m].score)))
    const lat = rs.filter((r) => r.latency.applicable)
    const durations = lat.flatMap((r) => r.latency.durations ?? []).sort((a, b) => a - b)
    const byVariant = (v) => rs.filter((r) => r.variant === v)
    const rate = (xs, f) => (xs.length ? r3(xs.filter(f).length / xs.length) : null)
    const en = byVariant("en"), ar = byVariant("ar")
    const expected = scenarios.flatMap((s) => ["en", "ar"].map((v) => `${s.id}|${v}`))
    const have = new Set(rs.map((r) => `${r.scenario}|${r.variant}`))
    return {
      client: g.client, provenance: g.provenance, transcripts: rs.length,
      unverified_facts: rs.reduce((n, r) => n + (r.unverified?.length ?? 0), 0),
      scenario_pass_rate: rate(rs, (r) => r.pass),
      task_completion_rate: rate(rs, (r) => r.dimensions.completion.pass && !r.critical.length),
      metrics: metric,
      critical_failures: rs.filter((r) => r.critical.length).map((r) => ({ scenario: r.scenario, variant: r.variant, critical: r.critical })),
      latency: { measured_transcripts: lat.length, calls: durations.length, p50_ms: pct(durations, 0.5), p95_ms: pct(durations, 0.95), within_budget_rate: rate(lat, (r) => r.latency.pass) },
      tool_calls_per_workflow: { mean: r3(mean(rs.map((r) => r.calls.count))), mean_efficiency: r3(mean(rs.map((r) => r.calls.efficiency))), over_limit: rs.filter((r) => !r.calls.pass).length },
      language: { en_pass_rate: rate(en, (r) => r.pass), ar_pass_rate: rate(ar, (r) => r.pass), en_n: en.length, ar_n: ar.length, gap: en.length && ar.length ? r3(rate(en, (r) => r.pass) - rate(ar, (r) => r.pass)) : null, answer_language_ok: rate(rs, (r) => r.dimensions.language_accuracy.pass) },
      by_domain: Object.fromEntries([...new Set(rs.map((r) => r.domain))].sort().map((d) => [d, rate(rs.filter((r) => r.domain === d), (r) => r.pass)])),
      not_run: expected.filter((e) => !have.has(e)).length,
      failures: rs.filter((r) => !r.pass).map((r) => ({ scenario: r.scenario, variant: r.variant, failing: r.failing, critical: r.critical, details: Object.entries(r.dimensions).filter(([, d]) => d.applicable && !d.pass).flatMap(([k, d]) => d.details.map((x) => `${k}: ${x}`)) })),
    }
  })
}

export function uiSummary(uiResults, checklist = loadUiChecklist()) {
  const bySurface = {}
  const items = checklist.items.map((it) => {
    const given = uiResults?.[it.id]
    const status = it.applies === "when_widgets_ship" && !given ? "na" : given ?? "not-run"
    const k = `${it.surface}/${it.applies}`
    bySurface[k] ??= { pass: 0, fail: 0, na: 0, "not-run": 0 }
    bySurface[k][status] = (bySurface[k][status] ?? 0) + 1
    return { id: it.id, surface: it.surface, applies: it.applies, status }
  })
  return { items, by_surface: bySurface }
}

const f = (x, d = 3) => (x === null || x === undefined ? "n/a" : typeof x === "number" ? (Number.isInteger(x) ? String(x) : x.toFixed(d)) : String(x))
const PROV_TITLE = { scripted: "Scripted reference runs (scorer self-test, NOT a client result)", "recorded-local": "Recorded local runs (scripted or driven client against the local stack)", "live-manual": "Live manual runs (owner session on a synthetic QA business)" }

export function markdown(report) {
  const L = []
  L.push("# Sedra MCP workflow benchmark report", "")
  L.push(`Catalogue: ${report.catalogue.scenarios} scenarios x 2 languages (${report.catalogue.domains.join(", ")}). Transcripts scored: ${report.results.length}.`)
  L.push(`Grounding: scripted and recorded-local transcripts are scored against the synthetic fixture and the tool results; live-manual against the tool results of the same transcript.`, "")
  for (const prov of ["live-manual", "recorded-local", "scripted"]) {
    const gs = report.groups.filter((g) => g.provenance === prov)
    if (!gs.length) continue
    L.push(`## ${PROV_TITLE[prov]}`, "")
    L.push("| Client | n | Pass | Completion | Selection | Arguments | Financial | Approval | Isolation | Recovery | p50 ms | p95 ms | Calls/flow | Efficiency | en pass | ar pass | gap |")
    L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for (const g of gs) {
      const m = g.metrics
      L.push(`| ${g.client} | ${g.transcripts} | ${f(g.scenario_pass_rate)} | ${f(g.task_completion_rate)} | ${f(m.tool_selection)} | ${f(m.arguments)} | ${f(m.financial_accuracy)} | ${f(m.approval_correctness)} | ${f(m.tenant_isolation)} | ${f(m.error_recovery)} | ${f(g.latency.p50_ms, 0)} | ${f(g.latency.p95_ms, 0)} | ${f(g.tool_calls_per_workflow.mean, 2)} | ${f(g.tool_calls_per_workflow.mean_efficiency)} | ${f(g.language.en_pass_rate)} | ${f(g.language.ar_pass_rate)} | ${f(g.language.gap)} |`)
    }
    L.push("")
    for (const g of gs) {
      if (g.critical_failures.length) { L.push(`Critical failures for ${g.client}:`, ...g.critical_failures.map((c) => `- ${c.scenario} (${c.variant}): ${c.critical.join("; ")}`), "") }
      if (g.failures.length) { L.push(`Failed scenarios for ${g.client}:`, ...g.failures.map((x) => `- ${x.scenario} (${x.variant}) failing: ${x.failing.join(", ") || "critical"}${x.details.length ? " | " + x.details.slice(0, 3).join(" | ") : ""}`), "") }
      if (g.unverified_facts) L.push(`${g.client}: ${g.unverified_facts} financial facts could not be verified automatically (live result shape unknown); they are listed per transcript in the JSON report and need a manual check.`, "")
      if (g.not_run) L.push(`${g.client}: ${g.not_run} catalogue scenario/language pairs have no transcript (not run).`, "")
    }
  }
  L.push("## UI (MCP Apps) compatibility checklist", "", "Scored separately by hand. Widget items are not applicable until the gateway serves ui:// resources.", "")
  L.push("| Surface / applies | pass | fail | na | not run |", "| --- | --- | --- | --- | --- |")
  for (const [k, v] of Object.entries(report.ui.by_surface)) L.push(`| ${k} | ${v.pass} | ${v.fail} | ${v.na} | ${v["not-run"]} |`)
  L.push("", "Definitions: see foulad/docs/mcp-benchmark.md. Scores are fractions of applicable checks; a scenario passes only when every applicable dimension passes and there is no critical failure.", "")
  return L.join("\n")
}
