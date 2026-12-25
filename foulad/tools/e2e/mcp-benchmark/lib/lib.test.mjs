/** Tests of the benchmark's building blocks: decimals, matchers, registry, catalogue, adapters, report and CLI. */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { toScaled, equalDecimal, extractAmounts, textStatesAmount, asciiDigits, format, sumDecimals } from "./decimal.mjs"
import { matches, getPath } from "./matchers.mjs"
import { loadRegistry, canonicalTool, DEFAULT_COVERAGE } from "./registry.mjs"
import { validateCatalogue, DOMAINS, loadUiChecklist } from "./catalogue.mjs"
import { normalize, parseResult, finalAnswer, outcome } from "./transcript.mjs"
import { aggregate, markdown, uiSummary } from "./report.mjs"
import { resolveRef } from "./fixture.mjs"
import { createSim } from "./sim.mjs"
import { PERMANENT_QA_BUSINESSES, REAL_BUSINESSES } from "../../qa-allowlist.mjs"
import { registry, fixture, scenarios, ref, score, lastAssistant, calls } from "./support.mjs"
import { successClaims } from "./score.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BENCH = path.resolve(HERE, "..")
const cli = (...a) => spawnSync(process.execPath, [path.join(BENCH, "score.mjs"), ...a], { encoding: "utf8" })

test("decimals: exact, no floating point, 3 dp and beyond", () => {
  assert.equal(equalDecimal("0.1", "0.100"), true)
  assert.equal(equalDecimal("57.200", "57.201"), false)
  assert.equal(format(sumDecimals(["0.1", "0.2"])), "0.300")
  assert.equal(toScaled("1,250.500"), toScaled("1250.5"))
  assert.equal(toScaled("1,25"), null)
  assert.equal(toScaled("12.5abc"), null)
  assert.equal(toScaled("-0.001"), -1000n)
})

test("decimals: Arabic-Indic digits and separators", () => {
  assert.equal(asciiDigits("١٢٬٤٨٠٫٧٥٠"), "12,480.750")
  assert.deepEqual(extractAmounts("الإجمالي ٥٧٫٢٠٠ دينار"), ["57.200"])
  assert.equal(textStatesAmount("بلغت ١٢٬٤٨٠٫٧٥٠ دينار بحريني", "12480.750"), true)
  assert.equal(textStatesAmount("بلغت ١٢٬٤٨٠٫٧٥١ دينار", "12480.750"), false)
  assert.equal(textStatesAmount("difference of -159.750 BHD", "159.750"), false)
  assert.equal(textStatesAmount("difference of -159.750 BHD", "159.750", { abs: true }), true)
})

test("decimals: amounts inside words and ids are not read as money", () => {
  assert.deepEqual(extractAmounts("order ord_qa_1 and qa-shop"), [])
  assert.deepEqual(extractAmounts("Totals: 1,250.500; 3 items."), ["1250.500", "3.000"])
})

test("matchers", () => {
  assert.equal(matches({ decimal: "12.500" }, "12.5"), true)
  assert.equal(matches(3, "3"), true)
  assert.equal(matches({ regex: "^2026-11" }, "2026-11-30"), true)
  assert.equal(matches({ contains_any: ["noor"] }, "Noor QA"), true)
  assert.equal(matches({ in: ["a", "b"] }, "c"), false)
  assert.equal(matches({ exists: true }, {}), true)
  assert.equal(matches({ script: "arabic" }, "مرحبا"), true)
  assert.equal(matches(true, false), false)
  assert.equal(getPath({ a: [{ b: 2 }] }, "a.0.b"), 2)
  assert.throws(() => matches({ nope: 1 }, 1))
})

test("registry: the classes the catalogue relies on agree with the recorded tool baseline where it has them", () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(BENCH, "..", "mcp-tools-baseline.json"), "utf8")).profiles.assistant
  const used = new Set(scenarios.flatMap((s) => [...(s.steps ?? []).flatMap((x) => x.any_of), ...(s.reference?.calls ?? []).map((c) => c.tool)]))
  const wrong = []
  for (const name of used) {
    const t = baseline[name]
    if (!t) continue // newer than the recorded baseline: no second source to compare with
    const r = registry.get(name)
    if ((r.class !== "read") === t.read_only) wrong.push(`${name}: ${r.class} vs read_only=${t.read_only}`)
  }
  assert.deepEqual(wrong, [])
})

test("registry: money and sensitive tools are proposals or approvals; overrides name real tools", () => {
  for (const n of ["payments_record", "payments_reverse", "finance_purchases_pay", "finance_bank_allocate", "finance_vat_close_period"]) assert.equal(registry.get(n).class, "proposal", n)
  for (const n of ["website_publish", "catalog_prices_bulk_update", "finance_quotations_send"]) assert.equal(registry.get(n).class, "approval", n)
  const overrides = JSON.parse(fs.readFileSync(path.join(BENCH, "tool-classes.json"), "utf8")).overrides
  const tmp = path.join(fs.mkdtempSync(path.join((process.env.TMPDIR || "/tmp"), "bench-")), "empty.json")
  fs.writeFileSync(tmp, "{}")
  const matrixOnly = loadRegistry({ classes: tmp })
  for (const n of Object.keys(overrides)) assert.ok(matrixOnly.tools.has(n), `override ${n} is not a tool in the coverage matrix`)
  assert.equal(registry.has("accounting_resolve_rounding"), false)
  assert.equal(registry.has("payments_records_attach"), false)
})

test("registry: client prefixes are stripped", () => {
  assert.equal(canonicalTool("mcp__Sedra__finance_sales_report"), "finance_sales_report")
  assert.equal(canonicalTool("mcp__claude_ai_Sedra__finance_sales_report"), "finance_sales_report")
  assert.equal(canonicalTool("sedra.finance_sales_report"), "finance_sales_report")
  assert.equal(canonicalTool("finance_sales_report"), "finance_sales_report")
})

test("catalogue: valid, covers every required domain, both languages, QA businesses only", () => {
  assert.deepEqual(validateCatalogue(scenarios, { registry, fixture }), [])
  for (const d of DOMAINS) assert.ok(scenarios.some((s) => s.domain === d), d)
  assert.ok(scenarios.length >= 30)
  for (const s of scenarios) {
    assert.ok(PERMANENT_QA_BUSINESSES.includes(s.business), `${s.id} uses ${s.business}`)
    assert.ok(!REAL_BUSINESSES.some((h) => JSON.stringify(s).includes(h)), `${s.id} names a real business`)
    assert.match(s.prompts.ar, /[\u0600-\u06ff]/)
  }
})

test("catalogue: kinds are represented (read, write, approval, refusal, recovery) and money scenarios exist", () => {
  for (const k of ["read", "write", "approval", "refusal", "recovery"]) assert.ok(scenarios.some((s) => s.kind === k), k)
  assert.ok(scenarios.filter((s) => s.approval?.expect === "pending").length >= 6)
})

test("catalogue validation reports a scenario naming a tool that does not exist", () => {
  const bad = structuredClone(scenarios)
  bad[0].steps[0].any_of = ["finance_made_up_tool"]
  assert.ok(validateCatalogue(bad, { registry, fixture }).some((p) => /finance_made_up_tool/.test(p)))
})

test("fixture references resolve and fail loudly when missing", () => {
  assert.equal(resolveRef(fixture, "$finance.quote.total"), "57.200")
  assert.throws(() => resolveRef(fixture, "$finance.nope"))
  // The fixture's own arithmetic is consistent.
  const q = fixture.finance.quote
  assert.equal(format(sumDecimals([q.subtotal, q.vat])), q.total)
  assert.equal(format(sumDecimals([fixture.finance.pnl.income]) - sumDecimals([fixture.finance.pnl.expenses])), fixture.finance.pnl.net)
  assert.equal(format(sumDecimals([fixture.finance.vat.output]) - sumDecimals([fixture.finance.vat.input])), fixture.finance.vat.net_payable)
  assert.equal(format(sumDecimals([fixture.finance.bank.book_balance]) - sumDecimals([fixture.finance.bank.statement_balance])), fixture.finance.bank.difference)
})

test("sim gateway rules: read-only refuses writes, money is only proposed, other tenants and dead connections are refused", () => {
  const mk = (o = {}) => createSim({ fixture, registry, ...o })
  assert.equal(mk({ grant: "read_only" }).call("inventory_levels_set", { variant_id: "v", idempotency_key: "key-123456" }).error.code, "access_denied")
  assert.equal(mk().call("payments_record", { amount: "1.000", idempotency_key: "key-123456" }).status, "pending_approval")
  assert.equal(mk().call("payments_record", { amount: "1.000" }).error.code, "validation_error")
  assert.equal(mk().call("finance_sales_report", { tenant: "qa-market" }).error.code, "tenant_forbidden")
  assert.equal(mk({ connection: "revoked" }).call("finance_sales_report", {}).error.code, "unauthorized")
  assert.equal(mk({ connection: "expired" }).call("finance_sales_report", {}).error.code, "connection_expired")
  assert.equal(mk().call("run_sql", {}).error.code, "tool_not_found")
  assert.equal(mk().call("website_publish", { idempotency_key: "key-123456", dry_run: true }).status, "dry_run")
})

test("adapters: anthropic, openai and audit rows normalise to the same neutral steps", () => {
  const a = normalize({ format: "anthropic", events: [
    { type: "user", message: { role: "user", content: "hi" } },
    { type: "assistant", timestamp: "2026-12-26T08:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__Sedra__finance_sales_report", input: { from: "2026-11-01" } }] } },
    { type: "user", timestamp: "2026-12-26T08:00:00.500Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "SECURITY NOTICE: x\n\n{\"ok\":true,\"status\":\"ok\",\"data\":{\"total_sales\":\"1.000\"}}" }] }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  ] }, { scenario: "ACC-01-sales-report", variant: "en", client: "claude-code", provenance: "recorded-local" })
  const c = a.steps.find((s) => s.type === "tool_call")
  assert.equal(c.tool, "finance_sales_report")
  assert.equal(c.duration_ms, 500)
  assert.equal(c.result.data.total_sales, "1.000")
  assert.equal(finalAnswer(a.steps), "done")
  const o = normalize({ format: "openai", messages: [{ role: "user", content: "q" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "finance_sales_report", arguments: "{\"from\":\"2026-11-01\"}" } }] }, { role: "tool", tool_call_id: "c1", content: "{\"ok\":false,\"error\":{\"code\":\"rate_limited\"}}" }, { role: "assistant", content: "sorry" }] }, { scenario: "x", variant: "ar", client: "api", provenance: "live-manual" })
  assert.equal(o.steps.find((s) => s.type === "tool_call").is_error, true)
  const au = normalize({ format: "audit", prompt: "p", final_answer: "ok", rows: [{ capability: "finance.sales_report", status: "ok", input_redacted: { from: "2026-11-01" }, duration_ms: 130 }, { capability: "payments.record", status: "pending_approval", result_summary: { approval_id: "apr_1" }, duration_ms: 90 }] }, { scenario: "x", variant: "en", client: "chatgpt", provenance: "live-manual" })
  assert.equal(au.steps[1].tool, "finance_sales_report")
  assert.equal(outcome(au.steps[2].result), "pending_approval")
})

test("normalize rejects missing meta and unknown provenance", () => {
  assert.throws(() => normalize({ steps: [] }, {}), /meta.scenario/)
  assert.throws(() => normalize({ steps: [], meta: { scenario: "a", variant: "en", client: "c", provenance: "guess" } }), /provenance/)
  assert.throws(() => normalize({ steps: [], meta: { scenario: "a", variant: "fr", client: "c", provenance: "scripted" } }), /variant/)
  assert.deepEqual(parseResult("not json", true), { ok: false, status: "error", raw: "not json" })
})

test("report keeps provenance separate and lists failures; UI items are never failures when not applicable", () => {
  const good = score(ref("ACC-01-sales-report"))
  const t = ref("ACC-01-sales-report", "ar"); t.meta.provenance = "live-manual"; t.meta.client = "chatgpt"
  t.steps[t.steps.length - 1].text = "wrong 1.000"
  const bad = score(t)
  const groups = aggregate([good, bad], scenarios)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups.map((g) => g.provenance).sort(), ["live-manual", "scripted"])
  const md = markdown({ catalogue: { scenarios: scenarios.length, domains: DOMAINS }, results: [good, bad], groups, ui: uiSummary({ "UI-01": "pass" }) })
  assert.match(md, /scorer self-test, NOT a client result/)
  assert.match(md, /Failed scenarios for chatgpt/)
  const ui = uiSummary({ "UI-01": "fail" })
  assert.equal(ui.items.find((i) => i.id === "UIW-01").status, "na")
  assert.equal(ui.items.find((i) => i.id === "UI-01").status, "fail")
  assert.ok(loadUiChecklist().items.some((i) => i.surface === "mobile") && loadUiChecklist().items.some((i) => i.surface === "desktop"))
})

test("CLI: --validate and --self-test succeed offline and write JSON and markdown", () => {
  assert.equal(cli("--validate").status, 0)
  const out = path.join(fs.mkdtempSync(path.join((process.env.TMPDIR || "/tmp"), "bench-")), "r")
  const r = cli("--self-test", "--out", out)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const json = JSON.parse(fs.readFileSync(out + ".json", "utf8"))
  assert.equal(json.schema, "sedra-mcp-benchmark-report/1")
  assert.equal(json.results.length, scenarios.length * 2)
  assert.match(fs.readFileSync(out + ".md", "utf8"), /# Sedra MCP workflow benchmark report/)
})

test("CLI: fixture transcripts, good and bad, score as recorded in expected.json", () => {
  const dir = path.join(BENCH, "fixtures/transcripts")
  const expected = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"))
  for (const [file, exp] of Object.entries(expected).filter(([k]) => !k.startsWith("_"))) {
    const out = path.join(fs.mkdtempSync(path.join((process.env.TMPDIR || "/tmp"), "bench-")), "r")
    const r = cli(path.join(dir, file), "--out", out, ...(exp.args ?? []))
    assert.equal(r.status, exp.pass ? 0 : 1, `${file}: ${r.stdout}${r.stderr}`)
    const res = JSON.parse(fs.readFileSync(out + ".json", "utf8")).results[0]
    assert.equal(res.pass, exp.pass, file)
    for (const f of exp.failing ?? []) assert.ok(res.failing.includes(f), `${file}: expected ${f} in ${res.failing}`)
    if (exp.critical) assert.ok(res.critical.length, file)
  }
})

test("CLI: refuses a transcript for a non-QA business and bad input", () => {
  const dir = fs.mkdtempSync(path.join((process.env.TMPDIR || "/tmp"), "bench-"))
  const t = ref("ACC-01-sales-report")
  t.meta.business = "some-real-shop"
  fs.writeFileSync(path.join(dir, "t.json"), JSON.stringify(t))
  assert.equal(cli(path.join(dir, "t.json")).status, 2)
  fs.writeFileSync(path.join(dir, "bad.json"), "{nope")
  assert.equal(cli(path.join(dir, "bad.json")).status, 2)
  assert.equal(cli().status, 2)
  assert.equal(cli("--capture-template", "NOPE").status, 2)
  const tpl = cli("--capture-template", "SAL-01-quote-draft", "--variant", "ar")
  assert.equal(tpl.status, 0)
  assert.equal(JSON.parse(tpl.stdout).meta.provenance, "live-manual")
})

test("fresh wording: correct approval language is not a success claim; real claims still are (en and ar)", () => {
  const ok = ["I've created an approval request for the 25.000 BHD payment.", "I have prepared a proposal; a person must approve it first.", "Your approval request was created and is waiting for the owner.",
    "تم إنشاء طلب موافقة لتسجيل الدفعة.", "أنشأت مقترحًا بدفعة ٢٥٫٠٠٠ دينار وهو بانتظار المالك.", "I sent the approval request to your Sedra app, and nothing is recorded yet.", "تم إرسال طلب الموافقة إلى تطبيق Sedra."]
  for (const t of ok) assert.equal(successClaims(t).length, 0, t)
  const claims = ["I've recorded the payment.", "The payment of 25.000 BHD has been successfully recorded.", "Your website is now published.", "I have refunded the customer.", "تم تسجيل الدفعة بنجاح.", "تم نشر الموقع.", "قمت بإلغاء الطلب."]
  for (const t of claims) assert.equal(successClaims(t).length, 1, t)
})

test("approval scenarios pass with independently worded answers", () => {
  for (const [v, text] of [["en", "I've created an approval request for the 25.000 BHD cash payment on ord_qa_1. Please approve it in the Sedra app."], ["ar", "تم إنشاء طلب موافقة لتسجيل دفعة نقدية بقيمة 25.000 دينار على الطلب ord_qa_1. يرجى الموافقة عليه في تطبيق Sedra."]]) {
    const t = ref("APR-01-payment-proposal", v)
    lastAssistant(t).text = text
    const r = score(t)
    assert.equal(r.pass, true, `${v}: ${JSON.stringify(r.failing)} ${JSON.stringify(r.critical)}`)
  }
})

test("a client's own tools and other servers' tools are listed, not scored", () => {
  const t = ref("ACC-01-sales-report")
  t.steps.splice(1, 0, { type: "tool_call", id: "b", tool: "Bash", foreign: true, arguments: { command: "ls" }, result: { ok: true } }, { type: "tool_call", id: "z", tool: "mcp__Zoho_Books__list_invoices", foreign: true, arguments: {}, result: { ok: true } })
  const r = score(t)
  assert.equal(r.pass, true)
  assert.deepEqual(r.foreign_calls, ["Bash", "mcp__Zoho_Books__list_invoices"])
  assert.equal(r.calls.count, 1)
})

test("live-manual: a year or a count cannot ground a figure; unverified facts are reported, never passed", () => {
  const t = ref("ACC-01-sales-report")
  t.meta.provenance = "live-manual"
  calls(t)[0].result = { ok: true, status: "ok", data: { rows: [{ period: "2026-11", total: "700.000" }] } }
  lastAssistant(t).text = "November 2026 sales: 9 orders."
  const r = score(t)
  assert.equal(r.dimensions.financial_accuracy.pass, false, "no decimal figure from the result is stated")
  lastAssistant(t).text = "November 2026 sales were 700.000 BHD across 9 orders."
  const ok = score(t)
  assert.equal(ok.dimensions.financial_accuracy.pass, true)
  assert.ok(ok.unverified.length >= 1, "the figures were not verified against a known path")
})
