/**
 * Sedra AI provider interface (docs/native-ai-execution.md). Business logic speaks only these types: no vendor SDK
 * type, model id format or header appears outside a provider adapter.
 */

/** The allowed product-intelligence uses of the included credits (owner rule; never development, coding or QA). */
export const PURPOSES = ["business_partner", "office_assignment", "merchant_conversation", "scheduled_review", "recommendation", "managed_agents_evaluation"] as const
export type Purpose = (typeof PURPOSES)[number]

/**
 * Sedra routes, mapped to provider models by the provider (Claude: providers/claude.ts CLAUDE_MODELS).
 * default = everyday work, lightweight = classification and short tasks, complex = hard multi-step reasoning.
 * `cheaper` and `cheapest` are the earlier names (kept working as aliases of default and lightweight).
 */
export type Route = "default" | "complex" | "lightweight" | "cheaper" | "cheapest"
export type Effort = "low" | "medium" | "high"

export type SedraMessage = { role: "user" | "assistant"; text: string }
/** A Sedra capability offered to the model as a tool; calls go through the capability pipeline, never directly. */
export type SedraTool = { name: string; description: string; input_schema: Record<string, unknown> }

export type AiTask = {
  run_id: string
  tenant_id: string
  purpose: Purpose
  route: Route
  effort: Effort
  /** Stable prefix first (system prompt, tool list): cacheable. */
  system: string
  tools: SedraTool[]
  /** Per-business and per-request data last. */
  messages: SedraMessage[]
  /** JSON schema for a structured result, when the task wants one. */
  output_schema?: Record<string, unknown>
  max_output_tokens: number
}

export type AiUsage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

export type AiResult = {
  status: "completed" | "refused" | "failed"
  text: string | null
  structured: unknown | null
  /** Tool calls the model asked for; the executor runs them through invoke() as the business's AI identity. */
  tool_calls: Array<{ name: string; input: unknown }>
  usage: AiUsage
  provider: string
  model: string
  provider_request_id: string | null
  stop_reason: string | null
  error?: string
}

export interface AiProvider {
  readonly id: string
  /** True for the fake provider: its runs are flagged simulated and never counted as real spend. */
  readonly simulated?: boolean
  /** Why the provider cannot run now (no key, not production, no client), or null; checked before any reservation. */
  unavailable?(): string | null
  /** Provider model id for a Sedra route. */
  modelFor(route: Route): string
  run(task: AiTask, o?: { signal?: AbortSignal }): Promise<AiResult>
}
