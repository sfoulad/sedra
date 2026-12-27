/**
 * The fixture state file: ids, handles and (local, short-lived) tokens of the synthetic businesses and connections.
 * It lives OUTSIDE the repository (default /tmp/sedra-acc-profiles/state.json, mode 0600) because it holds OAuth tokens of
 * a local scratch stack; nothing in it is a real secret and nothing in it is ever committed or printed.
 */
import fs from "node:fs"
import path from "node:path"

export const DEFAULT_STATE = process.env.ACC_STATE || "/tmp/sedra-acc-profiles/state.json"

export function loadState(file = DEFAULT_STATE) {
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, "utf8"))
}
export function saveState(state, file = DEFAULT_STATE) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
}

/** Variables for a template: own = the profile's business, x = the partner. */
export function varsFor(state, profileId) {
  const own = state.profiles?.[profileId]?.vars ?? {}
  const x = state.partner?.vars ?? {}
  const flat = { run: state.run, RUN: String(state.run).toUpperCase(), today: new Date().toISOString().slice(0, 10), in30: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) }
  for (const [k, v] of Object.entries(own)) flat[`own.${k}`] = v
  for (const [k, v] of Object.entries(x)) flat[`x.${k}`] = v
  return flat
}

export class UnresolvedError extends Error { constructor(names) { super(`fixture variable(s) not available: ${[...names].join(", ")}`); this.names = names } }

/** Replaces {{name}} in every string; expands { $pad: { item, count } } into an array. Throws UnresolvedError listing every missing name. */
export function resolveTemplate(value, vars) {
  const missing = new Set()
  const walk = (v) => {
    if (typeof v === "string") return v.replace(/\{\{([a-zA-Z0-9_.]+)\}\}/g, (m, k) => (k in vars && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : (missing.add(k), m)))
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      if (v.$pad) return Array.from({ length: v.$pad.count }, (_, i) => (typeof v.$pad.item === "string" ? walk(v.$pad.item) + `-${i}` : walk(v.$pad.item)))
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    }
    return v
  }
  const out = walk(value)
  if (missing.size) throw new UnresolvedError(missing)
  return out
}
