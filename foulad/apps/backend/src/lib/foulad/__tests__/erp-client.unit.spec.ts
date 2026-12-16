import {
  APPLY_EVENT_PATH, ERP_MAX_BODY_BYTES, PROVISION_PATH, PROVISION_STATUS_PATH, RECONCILE_PATH, STATUS_PATH, applyEvent, applyEventBody, classifyProvision, classifyResponse, erpGatewayConfig, newNonce,
  provisionBusiness, reconcileEvents, erpReport, erpReportBody, erpDocument, REPORT_PATH, DOCUMENT_PATH, sendSigned, signRequest, signedHeaders, signingString, siteStatus, traceId, wireActor, wireCorrelation,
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
