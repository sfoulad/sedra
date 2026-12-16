import type { AiProvider, AiResult, AiTask, Route } from "../types"
import { createHash, createHmac } from "node:crypto"
import { estimateTokens } from "../pricing"

/**
 * Claude adapter (first implementation of the Sedra provider interface), with a plain `fetch` client for
 * POST https://api.anthropic.com/v1/messages (no SDK dependency). The live guard refuses unless the process is the
 * production backend with ANTHROPIC_API_KEY set on that service only, or the owner's one-off flag is present
 * (docs/claude-api-product-intelligence-config.md). Tests inject a fake `send` or a fake `fetch`; nothing here runs
 * in development or CI without both a key and the guard.
 *
 * Request-shape facts, verified 2026-12-03 against the current Claude API reference (claude-api skill):
 * - Messages request: { model, max_tokens, system, messages, tools?, thinking: { type: "adaptive" },
 *   output_config: { effort } }. Confirmed for Opus 5.5, Sonnet 5.5 and Haiku 5.5 (adaptive is the default and, on
 *   Opus 5.5 and Sonnet 5.5, thinking cannot be disabled); budget_tokens returns 400 on all three. Thinking tokens are
 *   output tokens inside max_tokens, so a task needs headroom above its visible answer.
 * - output_config.effort accepts low | medium | high | xhigh | max. Opus 5.5 and Haiku 5.5 default to medium, Sonnet 5.5
 *   to high, so effort is always sent explicitly. Confirmed.
 * - Forced tool_choice ("any"/"tool") returns 400 on Opus 5.5 and Sonnet 5.5: we send "auto". Confirmed.
 * - Structured output: output_config.format = { type: "json_schema", schema }; every object in the schema needs
 *   additionalProperties: false, which `strictSchema` adds. Confirmed (shape and rule).
 * - Prompt caching: cache_control { type: "ephemeral" } on the last stable block (system, last tool); prefixes below
 *   the model's minimum length are silently not cached. Confirmed.
 * - stop_reason "refusal" is a normal HTTP 200 outcome (stop_details carries the category); usage fields
 *   input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens. Confirmed. input_tokens
 *   excludes cached tokens, so the four fields are priced separately.
 * - anthropic-version: "2026-10-21" is the current version; from it temperature/top_p/top_k return 400 (never sent).
 * - Server-side fallbacks (beta server-side-fallback-2026-07-01) are deliberately NOT sent: a fallback model bills at
 *   its own rates, which would bypass the approved model strategy and the worst-case reservation.
 * - Haiku 5.5 prices double above 100K prompt tokens (the price table is flat), so larger prompts are refused.
 */
export const OPUS = "claude-opus-5-5"
export const SONNET = "claude-sonnet-5-5"
export const HAIKU = "claude-haiku-5-5"

/**
 * Owner model strategy (2026-12-03): Sonnet by default, Haiku for lightweight tasks, Opus for complex tasks.
 * `cheaper` and `cheapest` are the earlier route names, kept working (cheaper = default, cheapest = lightweight).
 */
export const CLAUDE_MODELS: Record<Route, string> = { default: SONNET, complex: OPUS, lightweight: HAIKU, cheaper: SONNET, cheapest: HAIKU }

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"
export const ANTHROPIC_VERSION = "2026-10-21"
/** Haiku 5.5 is priced for prompts up to 100K tokens; longer prompts cost more than the price table says. */
export const HAIKU_MAX_INPUT_TOKENS = 100_000
const DEFAULT_TIMEOUT_MS = 120_000

export type ClaudeSend = (request: Record<string, unknown>, o: { signal?: AbortSignal }) => Promise<any>

/** Same rule as runtime-env.ts (chore/dev-environment-isolation): production unless positively local. */
function productionRuntime(env: Record<string, string | undefined>) {
  if (env.NODE_ENV === "production") return true
  if (Object.keys(env).some((k) => k.startsWith("RAILWAY_") && k !== "RAILWAY_TOKEN" && k !== "RAILWAY_API_TOKEN" && !!env[k])) return true
  return !["development", "test"].includes(String(env.NODE_ENV ?? ""))
}

/** Why a live call is not allowed here, or null. Never reveals the key's value. */
export function liveCallBlocked(env: Record<string, string | undefined> = process.env): string | null {
  if (!env.ANTHROPIC_API_KEY) return "not_configured"
  if (!productionRuntime(env) && env.SEDRA_CLAUDE_LIVE_CALLS !== "owner-approved") return "not_production"
  return null
}

/** Structured outputs need `additionalProperties: false` on every object; Sedra schemas may omit it. */
export function strictSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(strictSchema)
  if (!s || typeof s !== "object") return s
  const o: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) o[k] = strictSchema(v)
  if (o.type === "object" && o.additionalProperties === undefined) o.additionalProperties = false
  return o
}

/**
 * What Anthropic sees as the end user: a keyed hash of the business id (HMAC with SEDRA_SECRETS_KEY), never the raw id.
 * Without that secret (local runs) a prefixed sha256, still not the raw id. Stable per business, so abuse tracking works.
 */
export function userIdFor(tenantId: string, env: Record<string, string | undefined> = process.env): string {
  const secret = env.SEDRA_SECRETS_KEY
  const h = secret ? createHmac("sha256", secret).update(`sedra-claude-user:${tenantId}`) : createHash("sha256").update(`sedra-claude-user:v1:${tenantId}`)
  return `t_${h.digest("hex").slice(0, 32)}`
}

export function toClaudeRequest(task: AiTask, model: string, env: Record<string, string | undefined> = process.env): Record<string, unknown> {
  return {
    model,
    max_tokens: task.max_output_tokens,
    system: [{ type: "text", text: task.system, cache_control: { type: "ephemeral" } }],
    ...(task.tools.length ? { tools: task.tools.map((t, i) => ({ name: toolName(t.name), description: t.description, input_schema: t.input_schema, ...(i === task.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}) })), tool_choice: { type: "auto" } } : {}),
    messages: task.messages.map((m) => ({ role: m.role, content: m.text })),
    thinking: { type: "adaptive" },
    output_config: { effort: task.effort, ...(task.output_schema ? { format: { type: "json_schema", schema: strictSchema(task.output_schema) } } : {}) },
    metadata: { user_id: userIdFor(task.tenant_id, env) },
  }
}

/** Claude tool names allow letters, digits, "_" and "-": Sedra capability names use dots. */
const toolName = (n: string) => n.replace(/\./g, "_")

export function fromClaudeResponse(r: any, model: string, tools: Array<{ name: string }> = []): AiResult {
  const content: any[] = Array.isArray(r?.content) ? r.content : []
  const text = content.filter((b) => b?.type === "text").map((b) => b.text).join("") || null
  const stop = r?.stop_reason ?? null
  // Map back through the offered tools, so a capability name that itself contains "_" is restored exactly.
  const back = new Map(tools.map((t) => [toolName(t.name), t.name]))
  let structured: unknown = null
  if (text && stop !== "refusal") { try { structured = JSON.parse(text) } catch { structured = null } }
  // A truncated answer (thinking plus text ran into max_tokens) is not finished work: it fails, usage still charged.
  const truncated = stop === "max_tokens"
  return {
    status: stop === "refusal" ? "refused" : truncated ? "failed" : "completed",
    text: stop === "refusal" ? null : text,
    structured: truncated ? null : structured,
    tool_calls: content.filter((b) => b?.type === "tool_use").map((b) => ({ name: back.get(String(b.name)) ?? String(b.name).replace(/_/g, "."), input: b.input })),
    usage: {
      input_tokens: Number(r?.usage?.input_tokens ?? 0), output_tokens: Number(r?.usage?.output_tokens ?? 0),
      cache_read_input_tokens: Number(r?.usage?.cache_read_input_tokens ?? 0), cache_creation_input_tokens: Number(r?.usage?.cache_creation_input_tokens ?? 0),
    },
    provider: "claude", model: r?.model ?? model, provider_request_id: r?.id ?? null, stop_reason: stop,
    ...(truncated ? { error: "max_tokens" } : {}),
  }
}

/** An HTTP error answer from the API: no tokens were produced or billed. */
export class ClaudeHttpError extends Error {
  constructor(readonly code: string, readonly status: number, readonly requestId: string | null) { super(`Claude API error: ${code}`) }
}

const httpCode = (status: number, type: unknown) => {
  if (status === 401) return "authentication_failed"
  if (status === 403) return "permission_denied"
  if (status === 404) return "model_not_found"
  if (status === 413) return "request_too_large"
  if (status === 429) return "rate_limited"
  if (status === 529 || type === "overloaded_error") return "overloaded"
  if (status >= 500) return "provider_error"
  return "invalid_request"
}

export type ClaudeSendOptions = {
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  timeoutMs?: number
  /** Structured log sink; receives request id, model, usage and stop reason only (never keys, prompts or answers). */
  log?: (entry: Record<string, unknown>) => void
}

const defaultLog = (e: Record<string, unknown>) => console.info(`[sedra] claude ${JSON.stringify(e)}`)

/**
 * The network client: one POST per run, no retries (a failed run is settled and the caller falls back to the
 * deterministic result). The key is read from the environment at call time and only placed in the x-api-key header.
 */
export function createClaudeSend(o: ClaudeSendOptions = {}): ClaudeSend {
  const log = o.log ?? defaultLog
  return async (request, { signal } = {}) => {
    const env = o.env ?? process.env
    const key = env.ANTHROPIC_API_KEY
    if (!key) throw Object.assign(new Error("Claude provider unavailable: not_configured"), { code: "not_configured" })
    const ac = new AbortController()
    const onAbort = () => ac.abort()
    if (signal?.aborted) ac.abort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const started = Date.now()
    const model = String(request.model ?? "")
    try {
      let res: Response
      try {
        res = await (o.fetch ?? fetch)(ANTHROPIC_MESSAGES_URL, {
          method: "POST", signal: ac.signal, body: JSON.stringify(request),
          headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
        })
      } catch (e: any) {
        const code = ac.signal.aborted ? "timeout" : "network_error"
        log({ event: "claude.request.failed", model, error: code, ms: Date.now() - started })
        throw Object.assign(new Error(`Claude request failed: ${code}`), { code })
      }
      const requestId = res.headers.get("request-id")
      let body: any = null
      try { body = await res.json() } catch { body = null }
      if (!res.ok) {
        const code = httpCode(res.status, body?.error?.type)
        log({ event: "claude.request.error", model, status: res.status, error: code, error_type: body?.error?.type ?? null, request_id: requestId, ms: Date.now() - started })
        throw new ClaudeHttpError(code, res.status, requestId)
      }
      if (!body || typeof body !== "object") {
        log({ event: "claude.request.failed", model, error: "invalid_response", request_id: requestId, ms: Date.now() - started })
        throw Object.assign(new Error("Claude response was not JSON"), { code: "invalid_response" })
      }
      log({ event: "claude.request", model: body.model ?? model, request_id: requestId, message_id: body.id ?? null, stop_reason: body.stop_reason ?? null, usage: body.usage ?? null, ms: Date.now() - started })
      return body
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }
}

const failed = (model: string, error: string, requestId: string | null): AiResult => ({
  status: "failed", text: null, structured: null, tool_calls: [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  provider: "claude", model, provider_request_id: requestId, stop_reason: null, error,
})

export class ClaudeProvider implements AiProvider {
  readonly id = "claude"
  constructor(private send: ClaudeSend | null = null, private env: Record<string, string | undefined> = process.env) {}
  modelFor(route: Route) { return CLAUDE_MODELS[route] }
  unavailable() { return liveCallBlocked(this.env) ?? (this.send ? null : "no_client") }
  async run(task: AiTask, o: { signal?: AbortSignal } = {}): Promise<AiResult> {
    const blocked = liveCallBlocked(this.env)
    if (blocked || !this.send) throw Object.assign(new Error(`Claude provider unavailable: ${blocked ?? "no_client"}`), { code: blocked ?? "no_client" })
    const model = this.modelFor(task.route)
    const request = toClaudeRequest(task, model, this.env)
    // Priced for prompts up to 100K tokens on Haiku: refused before the call, nothing billed.
    if (model === HAIKU && estimateTokens(task.system, JSON.stringify(task.tools), ...task.messages.map((m) => m.text), JSON.stringify(task.output_schema ?? "")) > HAIKU_MAX_INPUT_TOKENS) return failed(model, "input_too_large", null)
    try {
      return fromClaudeResponse(await this.send(request, o), model, task.tools)
    } catch (e) {
      // An HTTP error answer produced and billed no tokens: a failed run with zero usage. Timeouts and network
      // errors (usage unknown) are rethrown, and the executor charges the whole reservation.
      if (e instanceof ClaudeHttpError) return failed(model, e.code, e.requestId)
      throw e
    }
  }
}

/** The production client: used by run-assignment's providerOf; refuses to run unless liveCallBlocked() is null. */
export const productionClaudeProvider = () => new ClaudeProvider(createClaudeSend())
