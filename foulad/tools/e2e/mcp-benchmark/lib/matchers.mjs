/** Small argument and text matchers used by the catalogue. A matcher is a literal, or an object with one operator. */
import { equalDecimal } from "./decimal.mjs"

export const lower = (s) => String(s ?? "").toLowerCase()

/** Value at a dotted path ("lines.0.qty"); undefined when absent. */
export function getPath(obj, path) {
  let cur = obj
  for (const k of String(path).split(".")) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[k]
  }
  return cur
}

/**
 * Operators: {exists:true}, {equals:v}, {decimal:"12.500"}, {in:[..]}, {regex:"..", flags:"i"},
 * {contains_any:[..]} (case-insensitive substring on a string), {min_length:n}, {script:"arabic"|"latin"}, {not_equals:v}, {any_of:[matcher..]}.
 * A bare string, number or boolean means equals (numbers and numeric strings compare as exact decimals).
 */
export function matches(matcher, value) {
  if (matcher === null || typeof matcher !== "object" || Array.isArray(matcher)) {
    if (typeof matcher === "number" || (typeof matcher === "string" && /^-?\d+(\.\d+)?$/.test(matcher))) {
      return value !== undefined && value !== null && (equalDecimal(String(value), String(matcher)) || value === matcher)
    }
    return value === matcher
  }
  if ("exists" in matcher) return (value !== undefined && value !== null && value !== "") === !!matcher.exists
  if ("equals" in matcher) return matches(matcher.equals, value)
  if ("not_equals" in matcher) return !matches(matcher.not_equals, value)
  if ("decimal" in matcher) return value !== undefined && value !== null && equalDecimal(String(value), String(matcher.decimal))
  if ("in" in matcher) return matcher.in.some((m) => matches(m, value))
  if ("regex" in matcher) return typeof value === "string" && new RegExp(matcher.regex, matcher.flags ?? "").test(value)
  if ("contains_any" in matcher) return typeof value === "string" && matcher.contains_any.some((t) => lower(value).includes(lower(t)))
  if ("min_length" in matcher) return typeof value === "string" && value.length >= matcher.min_length
  if ("script" in matcher) return typeof value === "string" && (matcher.script === "arabic" ? /[\u0600-\u06ff]/.test(value) : /[A-Za-z]/.test(value))
  if ("any_of" in matcher) return matcher.any_of.some((m) => matches(m, value))
  throw new Error(`Unknown matcher ${JSON.stringify(matcher)}`)
}
