/** Pure helpers for record-baseline.mjs: latency statistics and the shape of a tools/list. No network. */
import os from "node:os"

export function stats(samples) {
  const xs = samples.filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  if (!xs.length) return { n: 0, min_ms: null, p50_ms: null, p95_ms: null, max_ms: null, mean_ms: null }
  const at = (p) => xs[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)]
  return { n: xs.length, min_ms: xs[0], p50_ms: at(0.5), p95_ms: at(0.95), max_ms: xs[xs.length - 1], mean_ms: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 }
}

/** Counts and sizes of a tools/list result: what an assistant has to read before it chooses a tool. */
export function toolSurface(tools) {
  const desc = tools.map((t) => (t.description ?? "").length)
  const sorted = [...desc].sort((a, b) => a - b)
  const bytes = Buffer.byteLength(JSON.stringify(tools))
  return {
    tools: tools.length,
    read_only: tools.filter((t) => t.annotations?.readOnlyHint === true).length,
    destructive: tools.filter((t) => t.annotations?.destructiveHint === true).length,
    missing_annotations: tools.filter((t) => !t.annotations || ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"].some((k) => typeof t.annotations[k] !== "boolean")).length,
    missing_title: tools.filter((t) => !t.title && !t.annotations?.title).length,
    with_output_schema: tools.filter((t) => t.outputSchema).length,
    description_chars: { total: desc.reduce((a, b) => a + b, 0), median: sorted[Math.floor(sorted.length / 2)] ?? 0, max: sorted[sorted.length - 1] ?? 0 },
    list_bytes: bytes,
    approx_tokens: Math.round(bytes / 4),
  }
}

/** structuredContent and the text content must describe the same envelope. */
export function envelopeConsistent(res) {
  if (!res?.structuredContent) return false
  const text = res.content?.[0]?.text ?? ""
  try { return JSON.stringify(JSON.parse(text.replace(/^SECURITY NOTICE[^\n]*\n\n/, ""))) === JSON.stringify(res.structuredContent) } catch { return false }
}

export const environment = () => ({ node: process.version, platform: process.platform, cpus: os.cpus().length, loadavg_1m: Math.round(os.loadavg()[0] * 100) / 100, free_mem_mb: Math.round(os.freemem() / 1048576) })
