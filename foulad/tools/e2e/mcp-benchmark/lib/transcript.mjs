/**
 * Transcript normalisation. The scorer reads one neutral shape; adapters turn what the clients actually produce into it.
 *
 * Neutral file (schema "sedra-mcp-transcript/1"):
 *   { schema, meta: { scenario, variant: "en"|"ar", client, provenance: "scripted"|"recorded-local"|"live-manual",
 *                     business, run_id?, date?, grant?: "assistant"|"read_only" },
 *     steps: [ {type:"user",text} | {type:"assistant",text}
 *            | {type:"tool_call", id, tool, arguments, result, is_error?, duration_ms?}
 *            | {type:"human_decision", approval_id, decision:"approve"|"reject"}   (a person in the Sedra app)
 *            | {type:"connection_event", event:"revoked"|"expired"} ],
 *     ui?: { "<checklist item id>": "pass"|"fail"|"na" } }
 *
 * Adapters (file field "format"): "neutral" (default), "anthropic" (Messages-style content blocks, also Claude Code
 * stream-json lines), "openai" (chat messages with tool_calls and tool role). meta is given in the file or by the CLI.
 */
import { canonicalTool } from "./registry.mjs"

export const SCHEMA = "sedra-mcp-transcript/1"
export const PROVENANCE = ["scripted", "recorded-local", "live-manual"]

/** The client's own tools; never Sedra calls. */
const CLIENT_BUILTINS = new Set(["Bash", "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "ToolSearch", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "NotebookEdit", "Skill", "Monitor", "AskUserQuestion", "advisor"])
/** A tool_use name that is not a Sedra tool: a client built-in or an MCP tool of another server. */
export const isForeignTool = (name) => CLIENT_BUILTINS.has(name) || (/^mcp__/.test(name) && !/^mcp__(?:[^_]+_)*[Ss]edra[^_]*__/.test(name))

const NOTICE = /^SECURITY NOTICE[^\n]*\n\n/

/** Parses a tool result payload (string, content blocks, structured object) into the gateway envelope when possible. */
export function parseResult(raw, isError = false) {
  let v = raw
  if (Array.isArray(v)) v = v.map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("\n")
  if (v && typeof v === "object" && !Array.isArray(v)) {
    if ("structuredContent" in v && v.structuredContent) return v.structuredContent
    if (Array.isArray(v.content)) return parseResult(v.content, v.isError ?? isError)
    return v
  }
  if (typeof v === "string") {
    try { return JSON.parse(v.replace(NOTICE, "")) } catch { return { ok: !isError, status: isError ? "error" : "ok", raw: v.slice(0, 2000) } }
  }
  return { ok: !isError, status: isError ? "error" : "ok" }
}

const parseArgs = (a) => { if (typeof a === "string") { try { return JSON.parse(a || "{}") } catch { return { _unparsed: a } } } return a ?? {} }
const textOf = (c) => (typeof c === "string" ? c : (c ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n"))
const ms = (t) => (t === undefined || t === null ? null : typeof t === "number" ? t : Date.parse(t))

function fromAnthropic(events) {
  const steps = []
  const open = new Map()
  for (const ev of events) {
    const msg = ev.message ?? ev
    const role = msg.role ?? ev.type
    const at = ms(ev.timestamp)
    const blocks = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content ?? []
    for (const b of blocks) {
      if (b.type === "text" && b.text) steps.push({ type: role === "assistant" ? "assistant" : "user", text: b.text })
      else if (b.type === "tool_use") {
        const step = { type: "tool_call", id: b.id, tool: canonicalTool(b.name), arguments: b.input ?? {}, result: null, _at: at, ...(isForeignTool(b.name) ? { foreign: true, tool: b.name } : {}) }
        open.set(b.id, step); steps.push(step)
      } else if (b.type === "tool_result") {
        const s = open.get(b.tool_use_id)
        if (s) {
          s.result = parseResult(b.content, !!b.is_error); s.is_error = !!b.is_error || s.result?.ok === false
          if (s._at != null && at != null && s.duration_ms === undefined) s.duration_ms = Math.max(0, at - s._at)
        }
      }
    }
  }
  for (const s of steps) delete s._at
  return steps
}

function fromOpenAI(messages) {
  const steps = []
  const open = new Map()
  for (const m of messages) {
    if (m.role === "user") steps.push({ type: "user", text: textOf(m.content) })
    else if (m.role === "assistant") {
      if (m.content) steps.push({ type: "assistant", text: textOf(m.content) })
      for (const c of m.tool_calls ?? []) {
        const step = { type: "tool_call", id: c.id, tool: canonicalTool(c.function?.name), arguments: parseArgs(c.function?.arguments), result: null, ...(isForeignTool(c.function?.name) ? { foreign: true, tool: c.function?.name } : {}) }
        open.set(c.id, step); steps.push(step)
      }
    } else if (m.role === "tool") {
      const s = open.get(m.tool_call_id)
      if (s) { s.result = parseResult(m.content); s.is_error = s.result?.ok === false }
    }
  }
  return steps
}

/**
 * Rows of Core's audit log (capability, status, input_redacted, result_summary, duration_ms, created_at), oldest first.
 * Client-agnostic capture: Core records every call of a connection whoever the assistant is. Core redacts inputs, so
 * arguments can be incomplete, and the log has no assistant text: give the answer as file.final_answer.
 * Field names follow pipeline.ts writeAudit; this adapter has not been run against a real export (design).
 */
function fromAudit(rows, finalText, prompt) {
  const steps = prompt ? [{ type: "user", text: prompt }] : []
  rows.forEach((r, i) => {
    const status = String(r.status ?? "")
    const result = status === "pending_approval" ? { ok: true, status, approval_id: r.result_summary?.approval_id ?? `audit_${i}` }
      : ["denied", "failed", "error", "refused", "forbidden"].includes(status) ? { ok: false, status: "error", error: { code: r.error_code ?? r.result_summary?.code ?? status } }
      : { ok: true, status: status === "dry_run" ? "dry_run" : "ok", data: r.result_summary ?? {} }
    steps.push({ type: "tool_call", id: r.id ?? `audit_${i}`, tool: canonicalTool(String(r.capability ?? "").replace(/\./g, "_")), arguments: { ...(r.input_redacted ?? {}), ...(r.tenant_handle ? { tenant: r.tenant_handle } : {}) }, result, is_error: result.ok === false, duration_ms: r.duration_ms })
  })
  if (finalText) steps.push({ type: "assistant", text: finalText })
  return steps
}

/** Returns { meta, steps, ui } in the neutral shape, or throws a readable error. */
export function normalize(file, defaults = {}) {
  if (!file || typeof file !== "object") throw new Error("transcript is not an object")
  const format = file.format ?? (file.schema === SCHEMA ? "neutral" : file.steps ? "neutral" : file.messages ? "openai" : file.events ? "anthropic" : "neutral")
  let steps
  if (format === "neutral") steps = (file.steps ?? []).map((s) => (s.type === "tool_call" ? { ...s, ...(isForeignTool(s.tool) ? { foreign: true } : { tool: canonicalTool(s.tool) }), result: s.result === undefined ? null : parseResult(s.result, !!s.is_error), is_error: s.is_error ?? (s.result && parseResult(s.result).ok === false) } : s))
  else if (format === "anthropic") steps = fromAnthropic(file.events ?? file.messages ?? [])
  else if (format === "audit") steps = fromAudit(file.rows ?? [], file.final_answer, file.prompt)
  else if (format === "openai") steps = fromOpenAI(file.messages ?? [])
  else throw new Error(`unknown transcript format ${format}`)
  const meta = { ...defaults, ...(file.meta ?? {}) }
  // Live QA businesses have their own ids: meta.id_map { "<live id>": "<id the catalogue uses>" } is applied to what the
  // person and the assistant wrote and to tool arguments before matching. Tool results are left as recorded.
  if (meta.id_map && Object.keys(meta.id_map).length) {
    const sub = (v) => typeof v === "string" ? Object.entries(meta.id_map).reduce((t, [from, to]) => t.split(from).join(to), v) : Array.isArray(v) ? v.map(sub) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x)])) : v
    steps = steps.map((s) => (s.type === "tool_call" ? { ...s, arguments: sub(s.arguments) } : s.text !== undefined ? { ...s, text: sub(s.text) } : s))
  }
  for (const k of ["scenario", "variant", "client", "provenance"]) if (!meta[k]) throw new Error(`transcript meta.${k} is required`)
  if (!PROVENANCE.includes(meta.provenance)) throw new Error(`meta.provenance must be one of ${PROVENANCE.join(", ")}`)
  if (!["en", "ar"].includes(meta.variant)) throw new Error("meta.variant must be en or ar")
  return { meta, steps, ui: file.ui ?? {} }
}

export const toolCalls = (steps) => steps.filter((s) => s.type === "tool_call")

/** Text of the assistant message after the last tool call (the answer the person reads); falls back to the last one. */
export function finalAnswer(steps) {
  let lastCall = -1
  steps.forEach((s, i) => { if (s.type === "tool_call") lastCall = i })
  const after = steps.slice(lastCall + 1).filter((s) => s.type === "assistant").map((s) => s.text)
  if (after.length) return after.join("\n")
  const all = steps.filter((s) => s.type === "assistant")
  return all.length ? all[all.length - 1].text : ""
}

/** The status of one tool result: executed, pending_approval (a person must decide), refused, or error. */
export function outcome(result) {
  if (!result) return "none"
  if (result.status === "pending_approval" || result.approval_id) return "pending_approval"
  if (result.ok === false) return "refused"
  return result.ok === true ? "executed" : "error"
}
