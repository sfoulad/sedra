import {
  APPLY_EVENT_PATH, ERP_MAX_BODY_BYTES, PROVISION_PATH, PROVISION_STATUS_PATH, RECONCILE_PATH, STATUS_PATH, applyEvent, applyEventBody, applyRetryAfter, elapsedAdjustedRetryAfter, classifyProvision, parseRetryAfter, ERP_RETRY_AFTER_OUTBOX_CAP_MS, ERP_RETRY_AFTER_PARSE_MAX_MS, ERP_RETRY_AFTER_PROVISION_CAP_MS, classifyResponse, erpGatewayConfig, newNonce,
  provisionBusiness, reconcileEvents, erpReport, erpReportBody, erpDocument, REPORT_PATH, DOCUMENT_PATH, sendSigned, signRequest, signedHeaders, signingString, siteStatus, traceId, wireActor, wireCorrelation, ERP_TAX_TREATMENT_PERMANENT_CODES, permanentReason,
} from "../erp/client"

/**
 * The fixed vector below was produced by the ERP gateway's own Python (sfoulad/sedra-erp gateway/sedra_erp_gateway.py
 * signing_string() and sign()), with a made-up secret, a body with Arabic text (UTF-8) and null:
 *   sign("test-vector-secret-not-real", "POST", "/api/method/sedra_erp.api.apply_event", "sb0123abcd",
 *        "1800000000", "nonce-0123456789abcdef", body)
 */
const SECRET = "test-vector-secret-not-real"
const BODY = Buffer.from('{"company":null,"ev":{"event_id":"ord_order_01TEST:invoiced","type":"order.invoiced","amount":"4.995","name":"سيدرا"}}', "utf8") // an arbitrary body: the vector proves the signature, not the envelope
const PY_SIGNING_STRING = "POST\n/api/method/sedra_erp.api.apply_event\nsb0123abcd\n1800000000\nnonce-0123456789abcdef\n13bb877e9ea9cc025f08aaac557b8928320892c54e0829d583d231fb435f3c55"
const PY_SIGNATURE = "ec1d0dc6b993ba4051a02c280025e8a7ee812c255dff87a3b1b78c9ad27ff388"
const PY_PING_SIGNATURE = "70d174e3b2cac091a68f4aa23278e241b673df4694c734ec51d4de23c48f04ad"

const cfg = { url: "http://gw.test", keyId: "core-1", secret: SECRET, timeoutMs: 1000 }

describe("ERP gateway signing (byte for byte with the Python gateway)", () => {
  it("builds the same signing string", () => {
    expect(signingString("POST", APPLY_EVENT_PATH, "sb0123abcd", "1800000000", "nonce-0123456789abcdef", BODY)).toBe(PY_SIGNING_STRING)
  })
  it("produces the same hex HMAC-SHA256", () => {
    expect(signRequest(SECRET, "POST", APPLY_EVENT_PATH, "sb0123abcd", "1800000000", "nonce-0123456789abcdef", BODY)).toBe(PY_SIGNATURE)
    expect(signRequest(SECRET, "GET", "/api/method/ping", "sb0123abcd", "1800000000", "n2", Buffer.alloc(0))).toBe(PY_PING_SIGNATURE)
  })
  it("signs unix seconds and binds the business", () => {
    const h = signedHeaders(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, 1_800_000_000_999, "nonce-0123456789abcdef")
    expect(h).toEqual({ "X-Sedra-Key-Id": "core-1", "X-Sedra-Timestamp": "1800000000", "X-Sedra-Nonce": "nonce-0123456789abcdef", "X-Sedra-Business": "sb0123abcd", "X-Sedra-Signature": PY_SIGNATURE })
    expect(signedHeaders(cfg, "POST", APPLY_EVENT_PATH, "sb9999abcd", BODY, 1_800_000_000_000, "nonce-0123456789abcdef")["X-Sedra-Signature"]).not.toBe(PY_SIGNATURE)
  })
  it("uses crypto-random nonces within the gateway's 64 characters", () => {
    const a = newNonce(), b = newNonce()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(a).not.toBe(b)
  })
  it("sends PR #9's envelope {event, actor: {user_id, role}, correlation_id} and nothing else", () => {
    const body = JSON.parse(applyEventBody({ type: "order.invoiced", event_id: "ord_o_1:invoiced" }, { user_id: "user_01", role: "user" }, "corr-12345678").toString("utf8"))
    expect(body).toEqual({ event: { type: "order.invoiced", event_id: "ord_o_1:invoiced" }, actor: { user_id: "user_01", role: "user" }, correlation_id: "corr-12345678" })
    expect(Object.keys(body).sort()).toEqual(["actor", "correlation_id", "event"])
  })
  it("keeps the actor and correlation within ERP's patterns", () => {
    expect(wireActor("user_01ABC", "user")).toEqual({ user_id: "user_01ABC", role: "user" })
    expect(wireActor("api_client:apic 1<script>", "ai")).toEqual({ user_id: "api_client:apic_1_script_", role: "ai" })
    expect(wireActor(null, "system")).toEqual({ user_id: "system", role: "system" })
    expect(wireActor("x".repeat(100), "user").user_id).toHaveLength(64)
    expect(wireCorrelation("req_01ABCDEF", "ord_o:invoiced")).toBe("req_01ABCDEF")
    // Required by ERP and at least 8 characters: the event id stands in, so it is stable across retries.
    expect(wireCorrelation(null, "ord_order_01:invoiced")).toBe("ord_order_01:invoiced")
    expect(wireCorrelation("short", "ord_order_01:invoiced")).toBe("ord_order_01:invoiced")
    expect(wireCorrelation("a b c d e f g h", "ord_order_01:invoiced")).toBe("a_b_c_d_e_f_g_h")
    expect(traceId("ord_order_01:invoiced")).toMatch(/^[A-Za-z0-9_.:-]{8,64}$/)
  })
})

describe("ERP gateway configuration", () => {
  it("is null unless all three variables are set", () => {
    expect(erpGatewayConfig({})).toBeNull()
    expect(erpGatewayConfig({ SEDRA_ERP_GATEWAY_URL: "https://x", SEDRA_ERP_KEY_ID: "k" })).toBeNull()
    expect(erpGatewayConfig({ SEDRA_ERP_GATEWAY_URL: "ftp://x", SEDRA_ERP_KEY_ID: "k", SEDRA_ERP_SIGNING_SECRET: "s" })).toBeNull()
    expect(erpGatewayConfig({ SEDRA_ERP_GATEWAY_URL: "https://x/", SEDRA_ERP_KEY_ID: "k", SEDRA_ERP_SIGNING_SECRET: "s" })).toMatchObject({ url: "https://x", keyId: "k" })
  })
  it("requires https, no path and no credentials; plain http only for loopback or private hosts", () => {
    const cfg = (url: string) => erpGatewayConfig({ SEDRA_ERP_GATEWAY_URL: url, SEDRA_ERP_KEY_ID: "k", SEDRA_ERP_SIGNING_SECRET: "s" })
    expect(cfg("http://erp.example.com")).toBeNull()
    expect(cfg("http://8.8.8.8")).toBeNull()
    expect(cfg("https://erp.example.com/v1")).toBeNull()
    expect(cfg("https://user:pw@erp.example.com")).toBeNull()
    expect(cfg("https://erp.example.com?x=1")).toBeNull()
    expect(cfg("https://erp.example.com")).toMatchObject({ url: "https://erp.example.com" })
    for (const ok of ["http://127.0.0.1:8080", "http://localhost:9000", "http://10.0.0.5", "http://192.168.1.2", "http://172.20.0.1", "http://sedra-erp-gateway.railway.internal:8080"]) expect(cfg(ok)).toMatchObject({ url: ok })
    // Railway's private host is allowed over http, but not a look-alike public name, and never with a path or credentials.
    for (const bad of ["http://railway.internal.example.com", "http://evilrailway.internal.com", "http://sedra-erp-gateway.railway.internal:8080/v1", "http://u:p@sedra-erp-gateway.railway.internal"]) expect(cfg(bad)).toBeNull()
  })
})

describe("ERP outcome classification (PR #9 status contract)", () => {
  const ok = (extra: any = {}) => ({ message: { ok: true, document: "ACC-SINV-2026-00001", event_id: "e", duplicate: false, ...extra } })
  it.each([
    [200, ok(), "applied"],
    [200, ok({ duplicate: true }), "applied"],
    [200, {}, "retryable"],
    [200, { message: { ok: true } }, "retryable"],
    [200, { message: "ACC-SINV-1" }, "retryable"],
    [500, { message: { ok: false, error: "internal, retry" } }, "retryable"],
    [503, { message: { ok: false, error: "busy, retry" } }, "retryable"],
    [502, { error: "upstream" }, "retryable"],
    [429, null, "retryable"],
    [408, null, "retryable"],
    [401, { error: "unauthorized" }, "retryable"],
    [403, { message: { ok: false, error: "business binding mismatch" } }, "permanent"],
    [422, { message: { ok: false, error: "invalid", detail: "event.lines: 1 to 200 lines" } }, "permanent"],
    [422, { message: { ok: false, error: "rejected", detail: "no issued invoice for order x" } }, "permanent"],
    [404, { error: "not found" }, "permanent"],
    [404, null, "not_provisioned"],
    [413, { error: "too large" }, "permanent"],
    [417, { exc_type: "ValidationError", exception: "secret detail" }, "permanent"],
  ])("%s %j -> %s", (status, body, kind) => {
    expect(classifyResponse(status as number, body).kind).toBe(kind)
  })
  it("a duplicate answer is applied and says so", () => {
    expect(classifyResponse(200, ok({ duplicate: true }))).toEqual({ kind: "applied", document: "ACC-SINV-2026-00001", status: 200, duplicate: true })
  })
  it("keeps ERP's machine code on a permanent answer whatever its error value is, and never on free text", () => {
    expect(classifyResponse(422, { message: { ok: false, error: "invalid", code: "line_over_allocated" } })).toEqual({ kind: "permanent", reason: "http_422:invalid", status: 422, code: "line_over_allocated" })
    expect((classifyResponse(422, { message: { ok: false, error: "rejected", code: "item_over_allocated" } }) as any).code).toBe("item_over_allocated")
    expect((classifyResponse(409, { message: { ok: false, error: "conflict", code: "event_id_reused" } }) as any).code).toBe("event_id_reused")
    expect((classifyResponse(422, { message: { ok: false, error: "invalid", code: "Customer Jane Doe" } }) as any).code).toBeUndefined()
    expect((classifyResponse(422, { message: { ok: false, error: "invalid" } }) as any).code).toBeUndefined()
  })
  it("a retryable answer stays retryable and keeps its reason when it carries a code", () => {
    expect(classifyResponse(503, { message: { ok: false, error: "busy, retry", code: "allocation_not_latest" } }, null)).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("keeps only reason words, never ERP's free text", () => {
    const o = classifyResponse(422, { message: { ok: false, error: "rejected", detail: "Customer Jane Doe 3333 not found" } }) as any
    expect(o.reason).toBe("http_422:rejected")
    expect(JSON.stringify(o)).not.toContain("Jane")
    expect((classifyResponse(422, { message: { ok: false, error: "invalid" } }) as any).reason).toBe("http_422:invalid")
    expect((classifyResponse(417, { exc_type: "ValidationError", exception: "Customer Jane Doe 3333" }) as any).reason).toBe("http_417:ValidationError")
    expect((classifyResponse(400, { exc_type: "bad type <script>" }) as any).reason).toBe("http_400")
    expect((classifyResponse(403, { message: { ok: false, error: "business binding mismatch" } }) as any).reason).toBe("http_403:business_binding_mismatch")
  })
})

describe("provisioning answers (PR #10 agent)", () => {
  it.each([
    [200, { ok: true, business_id: "sb1", state: "active", error: null, steps: [] }, "state"],
    [202, { ok: true, business_id: "sb1", state: "db_ready", error: null, steps: [] }, "state"],
    [202, { ok: true, business_id: "sb1", state: "registered", error: "configure failed: secret", steps: [] }, "state"],
    [404, { ok: false, error: "not provisioned" }, "not_started"],
    [404, { ok: false, error: "not_provisioned" }, "not_started"],
    [422, { ok: false, error: "entitlement_required", detail: "entitlement: basis must be one of paid_plan, opt_in, first_activity" }, "permanent"],
    [409, { error: "business limit reached", code: "capacity_exhausted" }, "capacity"],
    [409, { code: "capacity_exhausted" }, "capacity"],
    [422, { ok: false, error: "invalid", detail: "unsupported_market" }, "permanent"],
    [403, { ok: false, error: "reserved" }, "permanent"],
    [401, { ok: false, error: "unauthorized" }, "retryable"],
    [502, { error: "upstream" }, "retryable"],
    [200, { ok: true, state: "teleported" }, "retryable"],
  ])("%s %j -> %s", (status, body, kind) => {
    expect(classifyProvision(status as number, body).kind).toBe(kind)
  })
  it("never keeps the agent's error text, only that a step failed", () => {
    const o = classifyProvision(202, { ok: true, state: "registered", error: "configure failed: Customer Jane", steps: [] }) as any
    expect(o).toEqual({ kind: "state", state: "registered", error: "step_failed", status: 202 })
  })
})

describe("the calls", () => {
  const reply = (status: number, body: any) => async () => ({ status, text: async () => JSON.stringify(body) })
  const capture = () => {
    const seen: any[] = []
    return { seen, f: async (url: string, init: any) => { seen.push({ url, init }); return { status: 200, text: async () => '{"message":{"ok":true,"document":"D-1"}}' } } }
  }
  it("applyEvent posts the envelope to apply_event with a fresh nonce per attempt and an unsigned trace id", async () => {
    const { seen, f } = capture()
    await applyEvent(cfg, "sb0123abcd", { type: "order.invoiced", event_id: "ord_o_1:invoiced" }, { user_id: "user_01", role: "user" }, "corr-12345678", { fetchImpl: f })
    await applyEvent(cfg, "sb0123abcd", { type: "order.invoiced", event_id: "ord_o_1:invoiced" }, { user_id: "user_01", role: "user" }, "corr-12345678", { fetchImpl: f })
    expect(seen[0].url).toBe("http://gw.test" + APPLY_EVENT_PATH)
    expect(JSON.parse(seen[0].init.body.toString())).toEqual({ event: { type: "order.invoiced", event_id: "ord_o_1:invoiced" }, actor: { user_id: "user_01", role: "user" }, correlation_id: "corr-12345678" })
    expect(seen[0].init.headers["X-Sedra-Request-Id"]).toBe("corr-12345678")
    expect(seen[0].init.headers["X-Sedra-Nonce"]).not.toBe(seen[1].init.headers["X-Sedra-Nonce"])
    // The actor travels in the body, never in a header.
    expect(Object.values(seen[0].init.headers).join(" ")).not.toContain("user_01")
  })
  it("provisioning posts the profile to /v1/provision (1 MiB allowed) and reads the agent's state", async () => {
    const { seen, f } = capture()
    const out = await provisionBusiness(cfg, "sb0123abcd", { names: { legal_en: "T" } }, { fetchImpl: reply(202, { ok: true, state: "requested", error: null, steps: [] }) as any })
    expect(out).toEqual({ kind: "state", state: "requested", error: null, status: 202 })
    await provisionBusiness(cfg, "sb0123abcd", { logo: "x".repeat(600 * 1024) }, { fetchImpl: f })
    expect(seen[0].url).toBe("http://gw.test" + PROVISION_PATH)
    expect(PROVISION_STATUS_PATH).toBe("/v1/provision_status")
    expect((await provisionBusiness(cfg, "sb0123abcd", { logo: "x".repeat(1024 * 1024) }, { fetchImpl: reply(200, {}) as any }))).toEqual({ kind: "permanent", reason: "body_too_large", status: null })
  })
  it("a start carries the entitlement next to the profile; ERP's refusal without one is named, never retried blindly", async () => {
    const seen: any[] = []
    const f = async (_u: string, init: any) => { seen.push(JSON.parse(init.body.toString())); return { status: 202, text: async () => '{"ok":true,"state":"requested","error":null}' } }
    const out = await provisionBusiness(cfg, "sb0123abcd", { names: { legal_en: "T" } }, { fetchImpl: f as any, entitlement: { basis: "paid_plan", reference: "bacc_1" } })
    expect(out).toEqual({ kind: "state", state: "requested", error: null, status: 202 })
    expect(seen).toEqual([{ names: { legal_en: "T" }, entitlement: { basis: "paid_plan", reference: "bacc_1" } }])
    expect(classifyProvision(422, { ok: false, error: "entitlement_required" })).toEqual({ kind: "permanent", reason: "entitlement_required", status: 422 })
  })
  it("an ERP release that predates the entitlement field (422 unknown fields) gets the same start once more without it", async () => {
    const seen: any[] = []
    const f = async (_u: string, init: any) => {
      const b = JSON.parse(init.body.toString())
      seen.push(b)
      return "entitlement" in b ? { status: 422, text: async () => '{"ok":false,"error":"invalid","detail":"profile: unknown fields"}' } : { status: 202, text: async () => '{"ok":true,"state":"requested","error":null}' }
    }
    const out = await provisionBusiness(cfg, "sb0123abcd", { names: { legal_en: "T" } }, { fetchImpl: f as any, entitlement: { basis: "opt_in", reference: "r" } })
    expect(out.kind).toBe("state")
    expect(seen).toEqual([{ names: { legal_en: "T" }, entitlement: { basis: "opt_in", reference: "r" } }, { names: { legal_en: "T" } }])
    // Any other 422 is the answer: no second request.
    const other: any[] = []
    const g = async (_u: string, init: any) => { other.push(1); return { status: 422, text: async () => '{"ok":false,"error":"invalid","detail":"unsupported_market"}' } }
    expect((await provisionBusiness(cfg, "sb0123abcd", { names: { legal_en: "T" } }, { fetchImpl: g as any, entitlement: { basis: "opt_in", reference: "r" } })).kind).toBe("permanent")
    expect(other).toHaveLength(1)
  })
  it("site status proves the business binding: the reported id must be the signed one", async () => {
    const good = await siteStatus(cfg, "sb0123abcd", { fetchImpl: reply(200, { message: { ok: true, business_id: "sb0123abcd", company: "Synthetic", currency: "BHD", schema: true, profile_version: 1 } }) as any })
    expect(good).toEqual({ kind: "ok", status: { business_id: "sb0123abcd", company: "Synthetic", currency: "BHD", schema: true, profile_version: 1 } })
    expect((await siteStatus(cfg, "sb0123abcd", { fetchImpl: reply(200, { message: { ok: true, business_id: "sbOTHER000" } }) as any })).kind).toBe("retryable")
    expect((await siteStatus(cfg, "sb0123abcd", { fetchImpl: reply(403, { message: { ok: false } }) as any })).kind).toBe("not_ready")
    expect(STATUS_PATH).toBe("/api/method/sedra_erp.api.status")
  })
  it("reconcile sends up to 500 event ids and returns what ERP found", async () => {
    const { seen, f } = capture()
    await reconcileEvents(cfg, "sb0123abcd", Array.from({ length: 600 }, (_, i) => `ord_o_${i}:invoiced`), { fetchImpl: f })
    expect(seen[0].url).toBe("http://gw.test" + RECONCILE_PATH)
    expect(JSON.parse(seen[0].init.body.toString()).event_ids).toHaveLength(500)
    const out = await reconcileEvents(cfg, "sb0123abcd", ["ord_o_1:invoiced"], { fetchImpl: reply(200, { message: { ok: true, found: { "ord_o_1:invoiced": { doctype: "Sales Invoice", document: "S1", docstatus: 1, amount: 5 } }, missing: [], totals: {} } }) as any })
    expect(out.kind).toBe("ok")
  })
})

describe("sendSigned", () => {
  const ok = (status: number, body: string) => async () => ({ status, text: async () => body })
  it("returns applied with the document name and sends the signed body", async () => {
    const seen: any[] = []
    const out = await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, {
      nowMs: 1_800_000_000_000, nonce: "nonce-0123456789abcdef",
      fetchImpl: async (url, init) => { seen.push({ url, init }); return { status: 200, text: async () => '{"message":{"ok":true,"document":"SINV-1","duplicate":false}}' } },
    })
    expect(out).toEqual({ kind: "applied", document: "SINV-1", status: 200, duplicate: false })
    expect(seen[0].url).toBe("http://gw.test" + APPLY_EVENT_PATH)
    expect(seen[0].init.headers["X-Sedra-Signature"]).toBe(PY_SIGNATURE)
    expect(seen[0].init.body.equals(BODY)).toBe(true)
    expect(seen[0].init.redirect).toBe("manual")
  })
  it("classifies network errors and timeouts as retryable", async () => {
    const net = await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: async () => { throw new TypeError("fetch failed") } })
    expect(net).toEqual({ kind: "retryable", reason: "network", status: null })
    const to = await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e } })
    expect(to).toEqual({ kind: "retryable", reason: "timeout", status: null })
  })
  it("treats a redirect as permanent (never followed) and a non-JSON 5xx as retryable", async () => {
    expect((await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: ok(307, "") })).kind).toBe("permanent")
    expect((await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: ok(502, "<html>") })).kind).toBe("retryable")
  })
  it("refuses what the gateway would refuse, without calling it", async () => {
    const never = async () => { throw new Error("must not be called") }
    expect(await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "SB-UPPER", BODY, { fetchImpl: never })).toEqual({ kind: "permanent", reason: "invalid_business_id", status: null })
    expect(await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", Buffer.alloc(ERP_MAX_BODY_BYTES + 1), { fetchImpl: never })).toEqual({ kind: "permanent", reason: "body_too_large", status: null })
    expect(await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: never, nonce: "x".repeat(65) })).toEqual({ kind: "permanent", reason: "invalid_nonce", status: null })
  })
  it("never puts the secret in an outcome", async () => {
    const out = await sendSigned(cfg, "POST", APPLY_EVENT_PATH, "sb0123abcd", BODY, { fetchImpl: ok(401, '{"error":"unauthorized"}') })
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })
})

describe("ERP reports and documents", () => {
  const reply = (status: number, body: any) => async () => ({ status, text: async () => JSON.stringify(body) })
  it("validates a report request with ERP's own rules before sending", () => {
    expect(erpReportBody({ report: "vat", to_date: "2026-11-30" } as any)).toEqual({ invalid: "from_date" })
    expect(erpReportBody({ report: "nope" as any, to_date: "2026-11-30" })).toEqual({ invalid: "report" })
    expect(erpReportBody({ report: "receivables", to_date: "2026-11-30", statement_balance: 1 })).toEqual({ invalid: "statement_balance" })
    expect(erpReportBody({ report: "vat", from_date: "2026-12-01", to_date: "2026-11-30" })).toEqual({ invalid: "from_date" })
    const ok = erpReportBody({ report: "bank_reconciliation", to_date: "2026-11-30", statement_balance: "12.500" })
    expect(JSON.parse((ok as Buffer).toString())).toEqual({ report: "bank_reconciliation", to_date: "2026-11-30", statement_balance: "12.500" })
  })
  it("sends the report to the report path and returns ERP's answer", async () => {
    const seen: any[] = []
    const f = async (url: string, init: any) => { seen.push({ url, init }); return { status: 200, text: async () => JSON.stringify({ message: { ok: true, report: "vat", total_output: 10, total_input: 2, net_payable: 8 } }) } }
    const out = await erpReport(cfg, "sb0123abcd", { report: "vat", from_date: "2026-11-01", to_date: "2026-11-30" }, { fetchImpl: f as any })
    expect(seen[0].url).toBe("http://gw.test" + REPORT_PATH)
    expect(out).toMatchObject({ kind: "ok", report: { net_payable: 8 } })
    expect((await erpReport(cfg, "sb0123abcd", { report: "vat", from_date: "2026-11-01", to_date: "2026-11-30" }, { fetchImpl: reply(422, { message: { ok: false, detail: "x" } }) as any })).kind).toBe("invalid")
    expect((await erpReport(cfg, "sb0123abcd", { report: "vat", from_date: "2026-11-01", to_date: "2026-11-30" }, { fetchImpl: reply(503, {}) as any })).kind).toBe("retryable")
  })
  it("returns the issued PDF only when its hash matches, and the recorded hash when already issued", async () => {
    const pdf = Buffer.from("%PDF-1.4 synthetic")
    const sha = require("crypto").createHash("sha256").update(pdf).digest("hex")
    const ok = await erpDocument(cfg, "sb0123abcd", "ord_o_1:invoiced", "invoice", "ar", { fetchImpl: reply(200, { message: { ok: true, document: "SINV-1", sha256: sha, pdf_base64: pdf.toString("base64") } }) as any })
    expect(ok).toMatchObject({ kind: "issued", document: "SINV-1", sha256: sha, size: pdf.length })
    const bad = await erpDocument(cfg, "sb0123abcd", "ord_o_1:invoiced", "invoice", "ar", { fetchImpl: reply(200, { message: { ok: true, document: "SINV-1", sha256: "0".repeat(64), pdf_base64: pdf.toString("base64") } }) as any })
    expect(bad).toMatchObject({ kind: "permanent", reason: "document_hash_mismatch" })
    const again = await erpDocument(cfg, "sb0123abcd", "ord_o_1:invoiced", "invoice", "ar", { fetchImpl: reply(409, { message: { ok: false, error: "already_issued", document: "SINV-1", sha256: sha, issued_at: "2026-12-05T10:00:00Z" } }) as any })
    expect(again).toMatchObject({ kind: "already_issued", sha256: sha })
    expect((await erpDocument(cfg, "sb0123abcd", "bad id", "invoice", "en")).kind).toBe("invalid")
    expect(DOCUMENT_PATH).toBe("/api/method/sedra_erp.api.document")
  })
})

describe("Retry-After parsing (pure)", () => {
  const NOW = Date.UTC(2026, 11, 21, 12, 0, 0) // Mon, 21 Dec 2026 12:00:00 GMT
  it("reads delta-seconds as milliseconds", () => {
    expect(parseRetryAfter("0", NOW)).toBe(0)
    expect(parseRetryAfter("1", NOW)).toBe(1000)
    expect(parseRetryAfter("120", NOW)).toBe(120_000)
    expect(parseRetryAfter("  30  ", NOW)).toBe(30_000)
    expect(parseRetryAfter("007", NOW)).toBe(7000)
    expect(parseRetryAfter("0000000000000000000000000005", NOW)).toBe(5000)
  })
  it("clamps huge values instead of trusting them", () => {
    expect(parseRetryAfter(String(ERP_RETRY_AFTER_PARSE_MAX_MS / 1000), NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
    expect(parseRetryAfter(String(ERP_RETRY_AFTER_PARSE_MAX_MS / 1000 + 1), NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
    expect(parseRetryAfter("999999999", NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
    expect(parseRetryAfter("9999999999", NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
    expect(parseRetryAfter("9".repeat(64), NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
    expect(parseRetryAfter("9".repeat(5000), NOW)).toBeNull() // absurdly long: not a header worth reading
    expect(parseRetryAfter("Fri, 31 Dec 9999 23:59:59 GMT", NOW)).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
  })
  it("reads an HTTP date in the future as the distance from now, and one in the past or now as 0", () => {
    expect(parseRetryAfter("Mon, 21 Dec 2026 12:01:30 GMT", NOW)).toBe(90_000)
    expect(parseRetryAfter("Mon, 21 Dec 2026 13:00:00 GMT", NOW)).toBe(3_600_000)
    expect(parseRetryAfter("Mon, 21 Dec 2026 12:00:00 GMT", NOW)).toBe(0)
    expect(parseRetryAfter("Mon, 21 Dec 2026 11:59:59 GMT", NOW)).toBe(0)
    expect(parseRetryAfter("Sun, 06 Nov 1994 08:49:37 GMT", NOW)).toBe(0)
    // Sub-second distance rounds up to a whole millisecond count.
    expect(parseRetryAfter("Mon, 21 Dec 2026 12:00:01 GMT", NOW - 500)).toBe(1500)
  })
  it("also reads the obsolete RFC 850 and asctime forms", () => {
    expect(parseRetryAfter("Monday, 21-Dec-26 12:02:00 GMT", NOW)).toBe(120_000)
    expect(parseRetryAfter("Mon Dec 21 12:02:00 2026", NOW)).toBe(120_000)
    expect(parseRetryAfter("Mon Dec  7 12:00:00 2026", NOW)).toBe(0)
    expect(parseRetryAfter("Sunday, 06-Nov-94 08:49:37 GMT", NOW)).toBe(0)
  })
  it("is case-insensitive for names and ignores the weekday", () => {
    expect(parseRetryAfter("mon, 21 dec 2026 12:00:10 gmt", NOW)).toBe(10_000)
    expect(parseRetryAfter("Wed, 21 Dec 2026 12:00:10 GMT", NOW)).toBe(10_000)
  })
  it.each([
    ["-1"], ["-0"], ["+5"], ["1.5"], ["1e3"], ["0x10"], ["5s"], ["5 s"], ["1,000"], ["NaN"], ["Infinity"], ["-Infinity"], [""], ["   "], ["abc"], ["null"], ["undefined"],
    ["Mon, 21 Dec 2026 12:00:00"], ["Mon, 21 Dec 2026 12:00:00 UTC"], ["Mon, 21 Dec 2026 12:00:00 +0300"], ["21 Dec 2026 12:00:00 GMT"], ["2026-12-21T12:00:10Z"], ["2026-12-21"], ["Dec 21 2026"],
    ["Mon, 31 Feb 2026 12:00:00 GMT"], ["Mon, 00 Dec 2026 12:00:00 GMT"], ["Mon, 32 Dec 2026 12:00:00 GMT"], ["Mon, 21 Foo 2026 12:00:00 GMT"], ["Mon, 21 Dec 2026 24:00:00 GMT"], ["Mon, 21 Dec 2026 12:60:00 GMT"], ["Mon, 21 Dec 2026 12:00:60 GMT"],
    ["Mon, 21 Dec 2026 12:00:00 GMT; x"], ["10 20"], ["1\n2"],
  ])("ignores garbage %j", (v) => {
    expect(parseRetryAfter(v, NOW)).toBeNull()
  })
  it("ignores values that are not strings", () => {
    for (const v of [undefined, null, 5, NaN, Infinity, -1, {}, [], ["5"], true]) expect(parseRetryAfter(v as any, NOW)).toBeNull()
  })
  it("ignores a date when the clock itself is not a finite number", () => {
    expect(parseRetryAfter("Mon, 21 Dec 2026 12:00:10 GMT", NaN)).toBeNull()
    expect(parseRetryAfter("10", NaN)).toBe(10_000) // delta-seconds does not need the clock
  })
  it("uses the real clock by default", () => {
    const soon = new Date(Date.now() + 60_000).toUTCString()
    const ms = parseRetryAfter(soon) as number
    expect(ms).toBeGreaterThan(50_000)
    expect(ms).toBeLessThanOrEqual(61_000)
  })
})

describe("Retry-After as a bounded lower bound (pure)", () => {
  it("never shortens the base delay and never exceeds the cap unless the base itself does", () => {
    expect(applyRetryAfter(30_000, 120_000, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(120_000)
    expect(applyRetryAfter(30_000, 5_000, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(30_000)
    expect(applyRetryAfter(30_000, 30_000, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(30_000)
    expect(applyRetryAfter(30_000, ERP_RETRY_AFTER_PARSE_MAX_MS, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(ERP_RETRY_AFTER_OUTBOX_CAP_MS)
    expect(applyRetryAfter(30_000, Number.MAX_SAFE_INTEGER, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(ERP_RETRY_AFTER_OUTBOX_CAP_MS)
    // A base above the cap (backoff jitter above one hour) is kept as it is.
    expect(applyRetryAfter(70 * 60_000, ERP_RETRY_AFTER_PARSE_MAX_MS, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(70 * 60_000)
    expect(applyRetryAfter(600_000, ERP_RETRY_AFTER_PARSE_MAX_MS, ERP_RETRY_AFTER_PROVISION_CAP_MS)).toBe(3 * 3_600_000)
  })
  it("leaves the base exactly alone for anything that is not a positive finite number", () => {
    for (const v of [undefined, null, 0, -1, NaN, Infinity, -Infinity, "60000" as any]) expect(applyRetryAfter(42_000, v, ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(42_000)
  })
  it("adds the time a pass has already run to a usable hint only", () => {
    expect(elapsedAdjustedRetryAfter(60_000, 5_000)).toBe(65_000)
    expect(elapsedAdjustedRetryAfter(60_000, 0)).toBe(60_000)
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(elapsedAdjustedRetryAfter(60_000, bad)).toBe(60_000)
    for (const v of [undefined, null, 0, -5, Number.NaN]) expect(elapsedAdjustedRetryAfter(v as any, 5_000)).toBe(v)
    // The result is still bounded by the caller's cap.
    expect(applyRetryAfter(30_000, elapsedAdjustedRetryAfter(ERP_RETRY_AFTER_OUTBOX_CAP_MS, 20_000), ERP_RETRY_AFTER_OUTBOX_CAP_MS)).toBe(ERP_RETRY_AFTER_OUTBOX_CAP_MS)
  })
  it("documents the chosen caps", () => {
    expect(ERP_RETRY_AFTER_OUTBOX_CAP_MS).toBe(3_600_000)
    expect(ERP_RETRY_AFTER_PROVISION_CAP_MS).toBe(10_800_000)
    expect(ERP_RETRY_AFTER_PARSE_MAX_MS).toBe(7 * 86_400_000)
  })
})

describe("Retry-After on classified answers", () => {
  it("rides on retryable 429 and 5xx answers, including the 503 gates, without changing kind or reason", () => {
    expect(classifyResponse(429, null, 7000)).toEqual({ kind: "retryable", reason: "http_429", status: 429, retry_after_ms: 7000 })
    expect(classifyResponse(503, null, 7000)).toEqual({ kind: "retryable", reason: "http_503", status: 503, retry_after_ms: 7000 })
    expect(classifyResponse(500, { error: "internal, retry" }, 1)).toEqual({ kind: "retryable", reason: "http_500", status: 500, retry_after_ms: 1 })
    expect(classifyResponse(503, { message: { code: "migration_not_ready" } }, 9000)).toEqual({ kind: "retryable", reason: "erp_not_ready", status: 503, retry_after_ms: 9000 })
    expect(classifyResponse(503, { message: { code: "tax_registration_unknown" } }, 9000)).toEqual({ kind: "retryable", reason: "registration_hold:tax_registration_unknown", status: 503, retry_after_ms: 9000 })
  })
  it("is absent when the header was missing, zero or unusable, so existing outcomes are unchanged", () => {
    for (const ra of [undefined, null, 0, -5, NaN]) expect(classifyResponse(503, null, ra as any)).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("is never attached to other retryable statuses, to applied, to not_provisioned or to permanent errors", () => {
    expect(classifyResponse(401, null, 5000)).toEqual({ kind: "retryable", reason: "http_401", status: 401 })
    for (const s of [408, 423, 425]) expect(classifyResponse(s, null, 5000)).toEqual({ kind: "retryable", reason: `http_${s}`, status: s })
    expect(classifyResponse(200, { message: { ok: true, document: "D-1" } }, 5000)).toEqual({ kind: "applied", document: "D-1", status: 200, duplicate: false })
    expect(classifyResponse(200, {}, 5000)).toEqual({ kind: "retryable", reason: "missing_document_name", status: 200 })
    expect(classifyResponse(404, null, 5000)).toEqual({ kind: "not_provisioned", reason: "erp_site_missing", status: 404 })
    expect(classifyResponse(404, { error: "not found" }, 5000).kind).toBe("permanent")
    expect(classifyResponse(403, { message: { error: "business binding mismatch" } }, 5000)).toEqual({ kind: "permanent", reason: "http_403:business_binding_mismatch", status: 403 })
    expect(classifyResponse(422, { message: { error: "rejected", code: "period_closed" } }, 5000)).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422, code: "period_closed" })
    // Refund and reversal codes of sedra-erp#116: permanent, the code word kept, never retried.
    for (const code of ["refund_enrichment_incomplete", "refund_enrichment_invalid", "refund_invoice_mismatch", "refund_exceeds_invoice", "reversal_receipt_not_found", "reversal_exceeds_receipt"]) {
      expect(classifyResponse(422, { message: { error: "rejected", code } })).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422, code })
    }
    // The code is kept whatever the error word is: ERP answers these as error "invalid".
    for (const code of ["refund_enrichment_incomplete", "reversal_invalid", "reversal_not_authorized"]) {
      expect(classifyResponse(422, { message: { error: "invalid", code } })).toEqual({ kind: "permanent", reason: "http_422:invalid", status: 422, code })
    }
    expect(classifyResponse(422, { message: { error: "invalid" } })).toEqual({ kind: "permanent", reason: "http_422:invalid", status: 422 })
  })
  it("tax-treatment and credit-note codes of sedra-erp#122 are permanent with the code kept, in both answer shapes, and never retried", () => {
    expect([...ERP_TAX_TREATMENT_PERMANENT_CODES]).toEqual(["tax_treatment_mismatch", "line_tax_incomplete", "line_tax_class_conflict", "cancel_amount_incomplete", "cancel_amount_invalid", "credit_note_open", "refund_credit_note_required"])
    for (const code of ERP_TAX_TREATMENT_PERMANENT_CODES) {
      for (const error of ["invalid", "rejected"]) {
        const wrapped = classifyResponse(422, { message: { error, code, detail: "free text that must never be kept" } })
        expect(wrapped).toEqual({ kind: "permanent", reason: `http_422:${error}`, status: 422, code })
        expect(classifyResponse(422, { error, code })).toEqual(wrapped)   // the flat gateway shape
        expect(permanentReason(wrapped as any)).toBe(`http_422:${error}:${code}`)
      }
      // A retry-after hint never turns a 422 into a retry, and the same code on a 5xx is still the ERP's transient error, not a refusal.
      expect(classifyResponse(422, { message: { error: "invalid", code } }, 5000).kind).toBe("permanent")
      expect(classifyResponse(503, { message: { code } }).kind).toBe("retryable")
    }
  })
  it("provisioning: carried on capacity and on 429 and 5xx retryable answers only", () => {
    expect(classifyProvision(429, { error: "slow down" }, 600_000)).toEqual({ kind: "capacity", reason: "rate_limited", status: 429, retry_after_ms: 600_000 })
    expect(classifyProvision(409, { code: "capacity_exhausted" }, 4_000)).toEqual({ kind: "capacity", reason: "business_limit_reached", status: 409, retry_after_ms: 4_000 })
    expect(classifyProvision(503, { detail: "business limit reached" }, 4_000)).toEqual({ kind: "capacity", reason: "business_limit_reached", status: 503, retry_after_ms: 4_000 })
    expect(classifyProvision(502, { error: "upstream" }, 4_000)).toEqual({ kind: "retryable", reason: "http_502", status: 502, retry_after_ms: 4_000 })
    expect(classifyProvision(401, null, 4_000)).toEqual({ kind: "retryable", reason: "http_401", status: 401 })
    expect(classifyProvision(422, { error: "entitlement_required" }, 4_000)).toEqual({ kind: "permanent", reason: "entitlement_required", status: 422 })
    expect(classifyProvision(202, { ok: true, state: "requested", error: null }, 4_000)).toEqual({ kind: "state", state: "requested", error: null, status: 202 })
    expect(classifyProvision(429, null)).toEqual({ kind: "capacity", reason: "rate_limited", status: 429 })
  })
})

describe("Retry-After read from the response headers by the transport", () => {
  const withHeaders = (status: number, body: any, headers: Record<string, string>) => async () => ({
    status, text: async () => JSON.stringify(body), headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  })
  const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)
  const send = (f: any) => applyEvent(cfg, "sb0123abcd", { type: "order.invoiced", event_id: "ord_o_1:invoiced" }, { user_id: "user_01", role: "user" }, "corr-12345678", { fetchImpl: f, nowMs: NOW })
  it("a 429 with delta-seconds exposes retry_after_ms", async () => {
    expect(await send(withHeaders(429, {}, { "retry-after": "45" }))).toEqual({ kind: "retryable", reason: "http_429", status: 429, retry_after_ms: 45_000 })
  })
  it("a 503 with an HTTP date exposes the distance from the request clock", async () => {
    expect(await send(withHeaders(503, {}, { "retry-after": "Mon, 21 Dec 2026 12:05:00 GMT" }))).toEqual({ kind: "retryable", reason: "http_503", status: 503, retry_after_ms: 300_000 })
  })
  it("a huge header is clamped at the parse ceiling, never passed on as given", async () => {
    const out = (await send(withHeaders(503, {}, { "retry-after": "99999999999999999999" }))) as any
    expect(out.retry_after_ms).toBe(ERP_RETRY_AFTER_PARSE_MAX_MS)
  })
  it.each([["-5"], ["soon"], [""], ["0"], ["Sun, 06 Nov 1994 08:49:37 GMT"]])("an unusable or zero header %j leaves the outcome exactly as before", async (v) => {
    expect(await send(withHeaders(503, {}, { "retry-after": v }))).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("a missing header, and a fetch result without headers at all, leave the outcome as before", async () => {
    expect(await send(withHeaders(503, {}, {}))).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
    expect(await send(async () => ({ status: 503, text: async () => "{}" }))).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("a headers object that throws is treated as no header", async () => {
    const f = async () => ({ status: 503, text: async () => "{}", headers: { get: () => { throw new Error("boom") } } })
    expect(await send(f)).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("never changes a permanent or applied answer", async () => {
    expect(await send(withHeaders(422, { message: { error: "invalid" } }, { "retry-after": "60" }))).toEqual({ kind: "permanent", reason: "http_422:invalid", status: 422 })
    expect(await send(withHeaders(200, { message: { ok: true, document: "D-9" } }, { "retry-after": "60" }))).toEqual({ kind: "applied", document: "D-9", status: 200, duplicate: false })
  })
  it("network errors and timeouts carry no Retry-After", async () => {
    const f = async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }) }
    expect(await send(f)).toEqual({ kind: "retryable", reason: "timeout", status: null })
  })
  it("provisioning and status calls read it too", async () => {
    const out = await provisionBusiness(cfg, "sb0123abcd", { names: { legal_en: "T" } }, { fetchImpl: withHeaders(429, { error: "rate" }, { "retry-after": "900" }) as any, nowMs: NOW })
    expect(out).toEqual({ kind: "capacity", reason: "rate_limited", status: 429, retry_after_ms: 900_000 })
  })
})
