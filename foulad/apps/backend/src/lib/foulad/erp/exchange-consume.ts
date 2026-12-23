import fs from "node:fs"
import { agreement, parseExchange, parseResults, type CoreState, type ExchangeRow, type ResultLine } from "./exchange-format"

/**
 * The consumer of the recorded-exchange bridge (sedra-erp docs/core-contracts/core-exchange-bridge.md, section 3): Core reads the result file ERP wrote
 * after applying an exchange file and checks that its own response handling agrees with what ERP did.
 *
 *   node_modules/.bin/ts-node --transpile-only src/lib/foulad/erp/exchange-consume.ts EXCHANGE.jsonl RESULT.jsonl
 *
 * Each answer goes through Core's real `classifyResponse` (client.ts); `coreStateOf` states the outbox state that follows (applied, dead letter,
 * pending retry or registration hold, or untouched for a row ERP never sent). The table lists, per event, ERP's label, the answer, Core's reading and whether
 * they agree. The exit code is 0 only when the result file covers every event exactly once in order, its summary agrees with the lines, and every line agrees.
 * Nothing is sent anywhere and nothing is written: this reads two files. The real transitions on a database are asserted by integration-tests/http/erp-exchange-producer.spec.ts.
 */
export type ConsumedLine = { event_id: string; type: string; erp_state: string; http_status: number | null; code: string | null; core: CoreState | null; agree: boolean; note: string }
export type ConsumeReport = { lines: ConsumedLine[]; problems: string[]; ok: boolean }

const codeOf = (l: ResultLine): string | null => {
  const b = l.body && typeof l.body === "object" ? (l.body.message && typeof l.body.message === "object" ? l.body.message : l.body) : null
  return typeof b?.code === "string" ? b.code : null
}

export function consume(exchangeText: string, resultText: string): ConsumeReport {
  const problems: string[] = []
  let rows: ExchangeRow[] = []
  try { rows = parseExchange(exchangeText).rows } catch { problems.push("the exchange file cannot be read") }
  const { lines: results, summary, problems: parseProblems } = parseResults(resultText)
  problems.push(...parseProblems)
  // Coverage: every event exactly once, in file order.
  if (results.length !== rows.length) problems.push(`the result file has ${results.length} lines for ${rows.length} events`)
  rows.forEach((r, i) => { if (results[i]?.event_id !== r.event_id) problems.push(`result line ${i + 1} is ${results[i]?.event_id ?? "missing"}, expected ${r.event_id}`) })
  const lines: ConsumedLine[] = results.map((l) => {
    const type = rows.find((r) => r.event_id === l.event_id)?.type ?? "?"
    if (!["applied", "rejected", "held", "not_sent"].includes(l.state)) return { event_id: l.event_id, type, erp_state: String(l.state), http_status: l.http_status ?? null, code: codeOf(l), core: null, agree: false, note: "unknown state" }
    const a = agreement(l)
    return { event_id: l.event_id, type, erp_state: l.state, http_status: l.http_status ?? null, code: codeOf(l), core: a.core, agree: a.agree, note: a.why }
  })
  // The summary must agree with the lines (the bridge's rule), so a result file cannot claim more than it shows.
  if (!summary) problems.push("the result file has no summary line")
  else {
    const n = (s: string) => lines.filter((x) => x.erp_state === s).length
    for (const [k, v] of [["events", lines.length], ["applied", n("applied")], ["rejected", n("rejected")], ["held", n("held")], ["not_sent", n("not_sent")]] as const) if ((summary as any)[k] !== v) problems.push(`summary ${k} is ${(summary as any)[k]}, the lines show ${v}`)
    if (summary.self_check === true) problems.push("the result is a self-check of the ERP's built-in exchange, not Core evidence")
  }
  for (const l of lines) if (!l.agree) problems.push(`${l.event_id}: ${l.note}`)
  return { lines, problems, ok: problems.length === 0 }
}

export function formatTable(report: ConsumeReport): string {
  const head = ["event_id", "type", "erp", "http", "code", "core status", "core reason", "agree"]
  const body = report.lines.map((l) => [l.event_id, l.type, l.erp_state, String(l.http_status ?? "-"), l.code ?? "-", l.core?.status ?? "?", l.core?.reason ?? "-", l.agree ? "yes" : "NO"])
  const w = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)))
  const row = (r: string[]) => r.map((c, i) => c.padEnd(w[i])).join("  ")
  return [row(head), row(w.map((n) => "-".repeat(n))), ...body.map(row)].join("\n")
}

export function main(argv: string[]): number {
  if (argv.length !== 2) { process.stderr.write("usage: exchange-consume.ts EXCHANGE.jsonl RESULT.jsonl\n"); return 2 }
  let ex: string, rs: string
  try { ex = fs.readFileSync(argv[0], "utf8"); rs = fs.readFileSync(argv[1], "utf8") } catch (e: any) { process.stderr.write(`cannot read: ${e.message}\n`); return 2 }
  const report = consume(ex, rs)
  process.stdout.write(formatTable(report) + "\n")
  for (const p of report.problems) process.stdout.write(`PROBLEM ${p}\n`)
  const agree = report.lines.filter((l) => l.agree).length
  process.stdout.write(`${report.ok ? "PASS" : "FAIL"} ${agree}/${report.lines.length} lines agree with Core's response handling\n`)
  return report.ok ? 0 : 1
}

if (require.main === module) process.exit(main(process.argv.slice(2)))
