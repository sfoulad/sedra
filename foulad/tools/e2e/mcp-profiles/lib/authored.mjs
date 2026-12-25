/**
 * The authored entry of every write capability: hand-written inputs.json first, then recipes.mjs (overrides) completed by the
 * schema synthesizer. Returns { entries, problems }. A capability with neither a usable entry nor a blocker is a problem,
 * and build-catalogue.mjs refuses to build: no scenario may stay "pending".
 */
import fs from "node:fs"
import path from "node:path"
import { DIR } from "./expected-tools.mjs"
import { synth, deriveAlt } from "./synth.mjs"
import { RECIPES } from "../recipes.mjs"

const schemas = JSON.parse(fs.readFileSync(path.join(DIR, "input-schemas.json"), "utf8"))
const hand = JSON.parse(fs.readFileSync(path.join(DIR, "inputs.json"), "utf8")).capabilities

export function loadEntries(snapshot) {
  const entries = {}, problems = {}
  for (const cap of snapshot.capabilities.filter((c) => c.action !== "read" && !c.platform_only)) {
    const schema = schemas[cap.name]
    const h = hand[cap.name] ?? null
    const r = RECIPES[cap.name]
    let e = null
    try {
      if (r && r.blocked) e = { blocked: r.blocked, input: {}, outcome: "allowed" }
      else if (r) {
        const input = synth(schema, { over: r.in })
        const gate = cap.approval_class
        const outcome = r.out ?? (gate === "approval" || gate === "proposal" ? "approval_created" : "allowed")
        const ALT_LITERAL = { booking_location_id: "bloc_01ARZ3NDEKTSV4RRFFQ69G5FAW", quotation_id: "quo_0123456789abcdef0124", sku: "ACC-ALT-{{RUN}}" }
        const fixAlt = (a) => (a ? JSON.parse(JSON.stringify(a).replace(/\{\{own\.([a-z0-9_]+)#dr\}\}/g, (m, v) => ((r.consumes ?? []).includes(v) ? m : ALT_LITERAL[v] ?? "acc_{{run}}_alt"))) : a)
        const alt = r.noAlt ? null : fixAlt(r.alt ?? deriveAlt(input, schema))
        if (!alt && !r.noAlt) throw new Error("no alternative payload could be derived: add alt to the recipe")
        const db = r.db ?? (outcome === "approval_created" ? { mode: "only_approval" } : { mode: "changed_own_only" })
        e = { outcome, input, alt, noAlt: !!r.noAlt, db, consumes: r.consumes ?? [], pre: r.pre ?? [], profile: r.profile, note: r.note, assumed: !!r.assumed }
      } else if (h) e = { ...h, consumes: h.consumes ?? [], pre: [] }
      else throw new Error("no recipe and no inputs.json entry")
      // bulk: the first bounded array, padded with a synthesized item
      const arr = Object.entries(cap.array_limits).filter(([, v]) => v.max !== null)
      if (e && !e.blocked && arr.length && !e.bulk) {
        const [prop] = arr[0]
        const items = schema.properties?.[prop]?.items ?? schema.properties?.[prop]?.anyOf?.find((s) => s.type === "array")?.items
        e.bulk = { property: prop, item: synth(items ?? {}, { key: prop, path: `$.${prop}[]` }) }
      }
    } catch (err) { problems[cap.name] = err.message }
    if (e) entries[cap.name] = e
  }
  return { entries, problems }
}
