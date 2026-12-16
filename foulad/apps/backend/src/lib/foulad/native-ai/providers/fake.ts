import type { AiProvider, AiResult, AiTask, AiUsage, Route } from "../types"

/**
 * Fake provider for tests and development: returns scripted results with recorded `usage`, never calls a network.
 * The only provider any test, CI job or development session may use (owner rule: credits are for product
 * intelligence only).
 */
export type Script = Partial<Omit<AiResult, "usage">> & { usage?: Partial<AiUsage>; throws?: string; delayMs?: number }

export class FakeProvider implements AiProvider {
  readonly id = "fake"
  /**
   * Simulated by default: runs are flagged in the ledger and never count as real spend. Unit tests of the real
   * ceilings pass { simulated: false } to stand in for a real provider (still no network call).
   */
  readonly simulated: boolean
  calls: AiTask[] = []
  constructor(private script: Script[] | ((t: AiTask) => Script) = [], o: { simulated?: boolean } = {}) { this.simulated = o.simulated ?? true }
  modelFor(_route: Route) { return "fake-model" }
  async run(task: AiTask, o: { signal?: AbortSignal } = {}): Promise<AiResult> {
    this.calls.push(task)
    const s = typeof this.script === "function" ? this.script(task) : this.script.shift() ?? {}
    if (s.delayMs) {
      // Honours the executor's abort signal like a real HTTP client (execution timeouts).
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, s.delayMs)
        o.signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { code: "timeout" })) }, { once: true })
      })
    }
    if (s.throws) throw new Error(s.throws)
    return {
      status: s.status ?? "completed", text: s.text ?? "ok", structured: s.structured ?? null, tool_calls: s.tool_calls ?? [],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...(s.usage ?? {}) },
      provider: this.id, model: this.modelFor(task.route), provider_request_id: s.provider_request_id ?? `fake_${this.calls.length}`, stop_reason: s.stop_reason ?? "end_turn",
      ...(s.error ? { error: s.error } : {}),
    }
  }
}
