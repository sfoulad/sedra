/** Runs PLAN as the business owner through the app API, filling the profile's variable map. Idempotent per run id. */
import { PLAN, PROPOSAL_ONLY_FALLBACKS } from "../seed-plan.mjs"
import { resolveTemplate, UnresolvedError } from "./state.mjs"

const dig = (o, path) => path.split(".").reduce((x, k) => (x == null ? x : x[Array.isArray(x) ? Number(k) : k]), o)
const pick = (body, paths) => { for (const p of paths) { const v = dig(body, p); if (typeof v === "string" && v) return v } return undefined }

export async function runPlan({ core, owner, handle, run, vars, only, log = () => {} }) {
  let slot = 0
  const slotAt = (k) => { const day = Math.floor(k / 10), idx = k % 10; const d = new Date(Date.now() + (31 + day) * 864e5).toISOString().slice(0, 10); const t = 6 * 60 + idx * 30; return `${d}T${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00.000Z` }
  const dayOf = (k) => new Date(Date.now() + (40 + k) * 864e5).toISOString().slice(0, 10)
  const base = { run, RUN: String(run).toUpperCase(), today: new Date().toISOString().slice(0, 10), in30: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) }
  const failures = []
  for (const ent of PLAN) {
    if (only && !only.includes(ent.entity)) continue
    for (const sfx of ent.copies) {
      for (const [n, step] of ent.steps.entries()) {
        const sub = (v) => JSON.parse(JSON.stringify(v).replaceAll("{sfx}", sfx).replace(/\{\{slot:next\}\}/g, () => slotAt(slot++)).replace(/\{\{slotday:(\d+)\}\}/g, (_m, k) => dayOf(Number(k) + COPY_INDEX(sfx))))
        const ctx = { ...base, ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [`own.${k}`, v])) }
        if (step.set) { try { for (const [k, v] of Object.entries(step.set)) vars[k] = resolveTemplate(sub(v), ctx) } catch (e) { if (!(e instanceof UnresolvedError)) throw e } continue }
        let input
        try { input = resolveTemplate(sub(step.input), ctx) } catch (e) { if (e instanceof UnresolvedError) { failures.push(`${ent.entity}${sfx} step ${n} ${step.cap}: ${e.message}`); break } throw e }
        const r = await core("POST", `/sedra/app/invoke/${step.cap}`, { token: owner.token, body: { tenant: handle, input, idempotency_key: `acc-seed-${run}-${ent.entity}${sfx}-${n}`.replace(/#/g, "-").slice(0, 120) } })
        if (r.status !== 200) { failures.push(`${ent.entity}${sfx} step ${n} ${step.cap}: ${r.status} ${r.json?.error?.code ?? ""}`); log(failures.at(-1)); break }
        const body = r.json?.data ?? r.json?.result ?? r.json
        for (const [name, paths] of Object.entries(step.capture ?? {})) {
          const id = pick(body, paths) ?? pick(r.json, paths)
          if (id) vars[name.replace("{sfx}", sfx)] = id
          else failures.push(`${ent.entity}${sfx}: could not read ${name.replace("{sfx}", sfx)} from the answer of ${step.cap}`)
        }
      }
    }
  }
  for (const [k, v] of Object.entries(PROPOSAL_ONLY_FALLBACKS)) vars[k] ??= resolveTemplate(v, base)
  return failures
}
const COPY_INDEX = (sfx) => ["", "#dr", "#rp", "#rc"].indexOf(sfx)
