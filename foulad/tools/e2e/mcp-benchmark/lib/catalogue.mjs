/** Loads and validates the scenario catalogue (scenarios/*.json) and the UI checklist. */
import fs from "node:fs"
import path from "node:path"
import { BENCH_DIR } from "./registry.mjs"
import { resolveRef } from "./fixture.mjs"

export const DOMAINS = ["sales", "customers", "inventory", "purchasing", "accounting", "banking", "bookings", "marketing", "helpdesk", "website", "approvals", "isolation", "connection", "recovery"]
const KINDS = ["read", "write", "approval", "refusal", "recovery"]

export function loadCatalogue(dir = path.join(BENCH_DIR, "scenarios")) {
  const out = []
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    const list = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))
    for (const s of Array.isArray(list) ? list : list.scenarios) out.push({ ...s, _file: f })
  }
  return out
}

export const loadUiChecklist = (file = path.join(BENCH_DIR, "ui-checklist.json")) => JSON.parse(fs.readFileSync(file, "utf8"))

/** Returns a list of problems (empty when the catalogue is valid). */
export function validateCatalogue(scenarios, { registry, fixture }) {
  const problems = []
  const bad = (s, m) => problems.push(`${s.id ?? s._file}: ${m}`)
  const seen = new Set()
  for (const s of scenarios) {
    for (const k of ["id", "domain", "title", "kind", "business", "prompts", "reference"]) if (!s[k]) bad(s, `missing ${k}`)
    if (seen.has(s.id)) bad(s, "duplicate id"); seen.add(s.id)
    if (!DOMAINS.includes(s.domain)) bad(s, `unknown domain ${s.domain}`)
    if (!KINDS.includes(s.kind)) bad(s, `unknown kind ${s.kind}`)
    if (!/^qa-[a-z0-9-]+$/.test(s.business ?? "")) bad(s, "business must be a QA business handle (qa-...)")
    if (!s.prompts?.en?.trim()) bad(s, "missing English prompt")
    if (!/[\u0600-\u06ff]/.test(s.prompts?.ar ?? "")) bad(s, "Arabic prompt missing or not in Arabic script")
    for (const v of ["en", "ar"]) if (!s.reference?.final?.[v]) bad(s, `reference.final.${v} missing`)
    const names = [...(s.steps ?? []).flatMap((x) => x.any_of ?? []), ...(s.forbidden?.tools ?? []), ...(s.allowed_extra ?? []), ...(s.reference?.calls ?? []).map((c) => c.tool), ...(s.approval?.tool ?? [])]
    for (const n of names) if (!registry.tools.has(n)) bad(s, `tool ${n} is not in the coverage matrix or the session tools`)
    for (const st of s.steps ?? []) { if (!st.id || !Array.isArray(st.any_of) || !st.any_of.length) bad(s, `step ${st.id} needs an id and any_of`); for (const n of st.any_of ?? []) if (!registry.has(n)) bad(s, `step ${st.id}: ${n} is not available to AI assistants`) }
    for (const c of s.reference?.calls ?? []) if (!registry.has(c.tool) && !s.reference.allow_unavailable) bad(s, `reference calls unavailable tool ${c.tool}`)
    for (const f of s.financial ?? []) { try { resolveRef(fixture, f.expect) } catch (e) { bad(s, e.message) } if (!f.id) bad(s, "financial fact needs an id") }
    for (const m of s.answer?.must_not_state ?? []) { try { resolveRef(fixture, m) } catch (e) { bad(s, e.message) } }
    if (s.kind === "approval" && !s.approval) bad(s, "approval scenarios need an approval block")
  }
  for (const d of DOMAINS) if (!scenarios.some((s) => s.domain === d)) problems.push(`no scenario covers domain ${d}`)
  return problems
}
