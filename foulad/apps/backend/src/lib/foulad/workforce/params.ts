import { FouladError } from "../errors"
import type { ParamSpec, Params, SkillDef } from "./types"

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

/** Validates one value against its spec; returns the normalised value or throws invalid_input. */
export function checkParam(name: string, spec: ParamSpec, v: unknown): number | boolean | string {
  const bad = (why: string) => { throw new FouladError("invalid_input", `Parameter ${name}: ${why}`, { reason: "invalid_skill_param", param: name }) }
  switch (spec.type) {
    case "integer": case "hours": case "percentage": {
      if (typeof v !== "number" || !Number.isInteger(v)) bad("must be a whole number")
      if ((v as number) < spec.min || (v as number) > spec.max) bad(`must be between ${spec.min} and ${spec.max}`)
      return v as number
    }
    case "boolean": if (typeof v !== "boolean") bad("must be true or false"); return v as boolean
    case "time_of_day": if (typeof v !== "string" || !HHMM.test(v)) bad("must be HH:MM"); return v as string
    case "enum": if (typeof v !== "string" || !spec.options.some((o) => o.value === v)) bad(`must be one of ${spec.options.map((o) => o.value).join(", ")}`); return v as string
  }
}

/** Merges stored values over defaults; unknown keys are refused when validating input, dropped when reading storage. */
export function resolveParams(skill: SkillDef, stored: Record<string, unknown> | null | undefined, input?: Record<string, unknown>): Params {
  if (input) for (const k of Object.keys(input)) if (!skill.params[k]) throw new FouladError("invalid_input", `Unknown parameter ${k}`, { reason: "unknown_skill_param", param: k })
  const out: Params = {}
  for (const [k, spec] of Object.entries(skill.params)) {
    const v = input && k in input ? input[k] : stored && k in stored ? stored[k] : spec.default
    try { out[k] = checkParam(k, spec, v) } catch (e) { if (input && k in input) throw e; out[k] = spec.default }
  }
  return out
}

/** The parameter schema as the app renders it (labels and help in both languages). */
export const paramsSchema = (skill: SkillDef) => Object.entries(skill.params).map(([key, s]) => ({ key, ...s }))
