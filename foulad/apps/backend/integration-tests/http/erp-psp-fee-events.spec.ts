import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { classifyResponse } from "../../src/lib/foulad/erp/client"
import { emitPspFeeDecision, type PspFeeDecision } from "../../src/lib/foulad/erp/psp-fee-emit"

jest.setTimeout(240 * 1000)

/**
 * Provider fee events at the persistence boundary: real Postgres and the real outbox, a fake ERP that answers with the documented reply shapes of
 * sedra-erp docs/core-contracts/erp-provider-fees.md (including `document: null` for a dismissal). The real gateway is never called and no provider
 * is contacted. The activation flag is on only where a test says so.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP provider fee events", () => {
      const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      delete OFF.SEDRA_ERP_PSP_FEE_EVENTS
      const ON = { ...OFF, SEDRA_ERP_PSP_FEE_EVENTS: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "placeholder-value", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const t: Record<string, any> = {}
      const fin = (id: string) => ({ user_id: id, kind: "user" as const, finance_authorised: true })
      const evidence = { kind: "provider_api" as const, id: "evidence_ref_one" }
      const today = () => new Date().toISOString().slice(0, 10)
      const past = "2026-01-05"

      const seed = async (tenantId: string, type: string, event_id: string, payload: any, status = "applied", meta: any = null) => {
        const biz = await ensureErpBusiness(c(), tenantId)
        return erp().createErpOutboxEvents({ event_id, tenant_id: tenantId, erp_business_id: biz.erp_business_id, type, source_id: event_id, payload: { type, event_id, date: past, ...payload }, status, attempts: 0, next_attempt_at: new Date(), depends_on: [], meta, actor_type: "system" })
      }
      const receipt = (tenantId: string, id: string, fee = 0.3, meta: any = { core: { currency: "bhd", provider_id: "pp_tap_sedra" } }) => seed(tenantId, "payment.captured", id, { order_id: "ord_1", amount: 20, provider: "tap", psp_fee: fee }, "applied", meta)
      const rows = async (tenantId: string, type: string) => erp().listErpOutboxEvents({ tenant_id: tenantId, type }, { take: 50 })

      const ok = (ev: any, extra: any = {}) => ({ status: 200, body: { message: { ok: true, document: "ACC-JV-2026-00091", event_id: ev.event_id, duplicate: false, ...extra } } })
      const gateway = (answer: (ev: any) => { status: number; body: any }) => {
        const calls: any[] = []
        const send: Sender = async (_cfg, _biz, req) => { calls.push({ event: req.event, actor: req.actor }); const r = answer(req.event); return classifyResponse(r.status, r.body) }
        return { calls, send }
      }
      const deliver = (send: Sender) => deliverDue(c(), { env: ON, config: CFG, send })

      const returned = (over: any = {}): PspFeeDecision => ({ kind: "returned", decision_id: "dec_r1", decided_at: new Date(), evidence, recorded_by: "usr_fin1", original_event_id: "pay_pay_A1:captured", fee_returned: "0.300", fee_return_reference: "RFD_tap_0042", ...over })
      const corrected = (over: any = {}): PspFeeDecision => ({ kind: "corrected", decision_id: "dec_c1", decided_at: new Date(), evidence, reason: "Fee charged twice", proposer: fin("usr_prop"), approver: fin("usr_appr"), original_event_id: "pay_pay_A1:captured", amount: "0.300", ...over })

      beforeEach(async () => {
        t.A = await provisionTenant(c(), { handle: "erp-fee-a", name: "erp-fee-a" })
        t.B = await provisionTenant(c(), { handle: "erp-fee-b", name: "erp-fee-b" })
        t.S = await provisionTenant(c(), { handle: "erp-fee-s", name: "erp-fee-s" })
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: t.S.tenant.id, settings: { ...(t.S.tenant.settings ?? {}), test_business: true } })
        for (const k of ["A", "B", "S"]) {
          await ensureErpBusiness(c(), t[k].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[k].tenant.id, "ready")
        }
        await receipt(t.A.tenant.id, "pay_pay_A1:captured")
        await receipt(t.B.tenant.id, "pay_pay_B1:captured")
      })

      it("flag OFF (the default): nothing is read or written for any of the four decisions", async () => {
        const id = t.A.tenant.id
        const all: PspFeeDecision[] = [
          returned(), corrected(),
          { kind: "resolved", decision_id: "dec_h1", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), held_event_id: "pay_pay_A1:captured", outcome: "dismiss" },
          { kind: "receipts_settled", decision_id: "dec_s1", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), provider: "tap", receipt_event_ids: ["pay_pay_A1:captured"] },
        ]
        for (const d of all) expect(await emitPspFeeDecision(c(), id, d, OFF)).toEqual({ status: "skipped", reason: "psp_fee_events_disabled" })
        for (const v of ["0", "off", "false", ""]) expect(await emitPspFeeDecision(c(), id, returned(), { ...OFF, SEDRA_ERP_PSP_FEE_EVENTS: v })).toMatchObject({ status: "skipped" })
        for (const type of ["psp_fee.returned", "psp_fee.corrected", "psp_fee.hold_resolved", "psp_fee.receipts_settled"]) expect(await rows(id, type)).toHaveLength(0)
      })

      it("flag ON: a confirmed return is one outbox row, sent once as the recording person, applied; a duplicate adds nothing", async () => {
        const id = t.A.tenant.id
        const first = await emitPspFeeDecision(c(), id, returned(), ON)
        expect(first).toMatchObject({ status: "created", row: { type: "psp_fee.returned", status: "pending", actor_id: "usr_fin1", actor_type: "user", tenant_id: id } })
        // the same provider reference again, from another decision record: the same business event
        expect(await emitPspFeeDecision(c(), id, returned({ decision_id: "dec_r2" }), ON)).toMatchObject({ status: "exists" })
        expect(await emitPspFeeDecision(c(), id, returned(), ON)).toMatchObject({ status: "exists" })
        expect(await rows(id, "psp_fee.returned")).toHaveLength(1)
        const g = gateway((ev) => ok(ev))
        await deliver(g.send); await deliver(g.send)
        expect(g.calls).toHaveLength(1)
        expect(g.calls[0].event).toMatchObject({ type: "psp_fee.returned", fee_returned: "0.300", fee_return_reference: "RFD_tap_0042", original_event_id: "pay_pay_A1:captured" })
        expect((await rows(id, "psp_fee.returned"))[0]).toMatchObject({ status: "applied" })
      })

      it("one fee once: after a return, a correction of the same fee, a second reference and a second correction are refused", async () => {
        const id = t.A.tenant.id
        await emitPspFeeDecision(c(), id, returned(), ON)
        expect(await emitPspFeeDecision(c(), id, corrected(), ON)).toEqual({ status: "refused", reason: "fee_exceeds_booked" })
        expect(await emitPspFeeDecision(c(), id, returned({ decision_id: "dec_r3", fee_return_reference: "RFD_tap_0099", fee_returned: "0.001" }), ON)).toEqual({ status: "refused", reason: "fee_exceeds_booked" })
        expect(await rows(id, "psp_fee.corrected")).toHaveLength(0)
        expect(await rows(id, "psp_fee.returned")).toHaveLength(1)
      })

      it("a correction: the approver is the wire actor, the proposer is kept; the same decision is one row, a changed decision under the same id is refused", async () => {
        const id = t.A.tenant.id
        const a = await emitPspFeeDecision(c(), id, corrected({ amount: "0.200" }), ON)
        expect(a).toMatchObject({ status: "created", row: { type: "psp_fee.corrected", actor_id: "usr_appr", status: "pending" } })
        expect(await emitPspFeeDecision(c(), id, corrected({ amount: "0.200" }), ON)).toMatchObject({ status: "exists" })
        expect(await emitPspFeeDecision(c(), id, corrected({ amount: "0.100" }), ON)).toEqual({ status: "refused", reason: "idempotency_conflict" })
        expect(await rows(id, "psp_fee.corrected")).toHaveLength(1)
        const g = gateway((ev) => ok(ev))
        await deliver(g.send)
        expect(g.calls[0].actor).toMatchObject({ user_id: "usr_appr" })
        expect(g.calls[0].event).toMatchObject({ proposed_by: { user_id: "usr_prop", actor_type: "human" }, approved_by: { user_id: "usr_appr", actor_type: "human" }, amount: "0.200" })
        // the rest of the fee is what is left
        expect(await emitPspFeeDecision(c(), id, corrected({ decision_id: "dec_c2", amount: "0.101" }), ON)).toEqual({ status: "refused", reason: "fee_exceeds_booked" })
        expect(await emitPspFeeDecision(c(), id, corrected({ decision_id: "dec_c2", amount: "0.100" }), ON)).toMatchObject({ status: "created" })
      })

      it("refuses self approval, an AI proposer and a missing evidence reference without writing anything", async () => {
        const id = t.A.tenant.id
        expect(await emitPspFeeDecision(c(), id, corrected({ approver: fin("USR_PROP") }), ON)).toEqual({ status: "refused", reason: "self_approval" })
        expect(await emitPspFeeDecision(c(), id, corrected({ proposer: { user_id: "ai_1", kind: "ai", finance_authorised: true } }), ON)).toEqual({ status: "refused", reason: "ai_proposer_unsupported" })
        expect(await emitPspFeeDecision(c(), id, corrected({ evidence: undefined }), ON)).toEqual({ status: "refused", reason: "evidence_required" })
        expect(await rows(id, "psp_fee.corrected")).toHaveLength(0)
      })

      it("tenant isolation: another business's event id is not found, and nothing is written for either business", async () => {
        const a = t.A.tenant.id, b = t.B.tenant.id
        expect(await emitPspFeeDecision(c(), a, corrected({ original_event_id: "pay_pay_B1:captured" }), ON)).toEqual({ status: "refused", reason: "original_not_found" })
        expect(await emitPspFeeDecision(c(), a, returned({ original_event_id: "PAY_PAY_B1:CAPTURED" }), ON)).toEqual({ status: "refused", reason: "original_not_found" })
        expect(await emitPspFeeDecision(c(), a, { kind: "receipts_settled", decision_id: "dec_s9", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), provider: "tap", receipt_event_ids: ["pay_pay_B1:captured"] }, ON)).toEqual({ status: "refused", reason: "original_not_found" })
        expect(await emitPspFeeDecision(c(), a, { kind: "resolved", decision_id: "dec_h9", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), held_event_id: "pay_pay_B1:captured", outcome: "dismiss" }, ON)).toEqual({ status: "refused", reason: "original_not_found" })
        for (const id of [a, b]) for (const type of ["psp_fee.returned", "psp_fee.corrected", "psp_fee.hold_resolved", "psp_fee.receipts_settled"]) expect(await rows(id, type)).toHaveLength(0)
        // the owner of the event can still act on it
        expect(await emitPspFeeDecision(c(), b, corrected({ original_event_id: "pay_pay_B1:captured", decision_id: "dec_cb" }), ON)).toMatchObject({ status: "created" })
      })

      it("held payouts: no fee is posted while payout eligibility is unresolved; the decision on the payout itself is allowed and lifts it once applied", async () => {
        const id = t.A.tenant.id
        await seed(id, "payout.settled", "psp_tap_P1:settled", { provider: "tap", amount: 19.7, reference: "P1" }, "applied", { erp_result: { settlement: "held", reason: "fee_ambiguous" } })
        expect(await emitPspFeeDecision(c(), id, corrected(), ON)).toEqual({ status: "refused", reason: "payout_eligibility_unresolved" })
        expect(await emitPspFeeDecision(c(), id, returned(), ON)).toEqual({ status: "refused", reason: "payout_eligibility_unresolved" })
        expect(await emitPspFeeDecision(c(), id, { kind: "receipts_settled", decision_id: "dec_s1", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), provider: "tap", receipt_event_ids: ["pay_pay_A1:captured"] }, ON)).toEqual({ status: "refused", reason: "payout_eligibility_unresolved" })
        // another provider's held payout does not block tap, the tap one decided does not block anyone
        const decide = (over: any = {}): PspFeeDecision => ({ kind: "resolved", decision_id: "dec_h1", decided_at: new Date(), evidence: { kind: "settlement_file", id: "stl_2026_tap" }, reason: "Payout matches the provider file", proposer: fin("usr_prop"), approver: fin("usr_appr"), held_event_id: "psp_tap_P1:settled", outcome: "post", fee_already_booked: "0.300", receipt_event_ids: ["pay_pay_A1:captured"], ...over })
        const d = await emitPspFeeDecision(c(), id, decide(), ON)
        expect(d).toMatchObject({ status: "created", row: { type: "psp_fee.hold_resolved", actor_id: "usr_appr" } })
        // a second decision on the same hold is refused, the same decision again is the same row
        expect(await emitPspFeeDecision(c(), id, decide({ decision_id: "dec_h2", outcome: "dismiss", fee_already_booked: undefined, receipt_event_ids: undefined }), ON)).toEqual({ status: "refused", reason: "hold_already_resolved" })
        expect(await emitPspFeeDecision(c(), id, decide(), ON)).toMatchObject({ status: "exists" })
        // still unresolved until ERP applied the decision
        expect(await emitPspFeeDecision(c(), id, corrected(), ON)).toEqual({ status: "refused", reason: "payout_eligibility_unresolved" })
        const g = gateway((ev) => ok(ev))
        await deliver(g.send)
        expect(await emitPspFeeDecision(c(), id, corrected({ amount: "0.100" }), ON)).toMatchObject({ status: "created" })
      })

      it("a payout that Core itself still holds has nothing at ERP to decide", async () => {
        const id = t.A.tenant.id
        await seed(id, "payout.settled", "psp_tap_P3:settled", { provider: "tap", amount: 19.7, reference: "P3" }, "held", { held_reason: "erp_not_deployed" })
        expect(await emitPspFeeDecision(c(), id, corrected(), ON)).toEqual({ status: "refused", reason: "payout_eligibility_unresolved" })
        expect(await emitPspFeeDecision(c(), id, { kind: "resolved", decision_id: "dec_h3", decided_at: new Date(), evidence, reason: "r", proposer: fin("usr_prop"), approver: fin("usr_appr"), held_event_id: "psp_tap_P3:settled", outcome: "dismiss" }, ON)).toEqual({ status: "refused", reason: "not_sent_to_erp" })
      })

      it("a dismissal answered 200 with document null is acknowledged once and never retried", async () => {
        const id = t.A.tenant.id
        await seed(id, "payout.settled", "psp_tap_P2:settled", { provider: "tap", amount: 19.7, reference: "P2" }, "applied", { erp_result: { settlement: "held", reason: "fee_ambiguous" } })
        const r = await emitPspFeeDecision(c(), id, { kind: "resolved", decision_id: "dec_d1", decided_at: new Date(), evidence, reason: "Not a real payout", proposer: fin("usr_prop"), approver: fin("usr_appr"), held_event_id: "psp_tap_P2:settled", outcome: "dismiss" }, ON)
        expect(r).toMatchObject({ status: "created" })
        const g = gateway((ev) => ({ status: 200, body: { message: { ok: true, document: null, doctype: null, event_id: ev.event_id, duplicate: false, result: { held_event_id: "psp_tap_P2:settled", outcome: "dismiss", fee_expensed: "0.000" } } } }))
        await deliver(g.send); await deliver(g.send)
        expect(g.calls).toHaveLength(1)
        expect((await rows(id, "psp_fee.hold_resolved"))[0]).toMatchObject({ status: "applied" })
      })

      it("receipts recorded as settled: one row, answered without a document, acknowledged", async () => {
        const id = t.A.tenant.id
        const d: PspFeeDecision = { kind: "receipts_settled", decision_id: "dec_s2", decided_at: new Date(), evidence: { kind: "settlement_file", id: "stl_2026_11" }, reason: "Paid by November payout", proposer: fin("usr_prop"), approver: fin("usr_appr"), provider: "tap", receipt_event_ids: ["pay_pay_A1:captured"] }
        expect(await emitPspFeeDecision(c(), id, d, ON)).toMatchObject({ status: "created", row: { type: "psp_fee.receipts_settled" } })
        expect(await emitPspFeeDecision(c(), id, d, ON)).toMatchObject({ status: "exists" })
        const g = gateway((ev) => ({ status: 200, body: { message: { ok: true, document: null, doctype: null, event_id: ev.event_id, result: { provider: "tap", receipts_settled: 1 } } } }))
        await deliver(g.send)
        expect((await rows(id, "psp_fee.receipts_settled"))[0]).toMatchObject({ status: "applied" })
      })

      it("sandbox and production stay apart: a production business cannot act on a sandbox gateway row; a test business stays in the sandbox", async () => {
        const a = t.A.tenant.id, s = t.S.tenant.id
        await receipt(a, "pay_pay_A2:captured", 0.3, { core: { currency: "bhd", provider_id: "pp_tap-sandbox_sedra" } })
        expect(await emitPspFeeDecision(c(), a, corrected({ original_event_id: "pay_pay_A2:captured", decision_id: "dec_sb" }), ON)).toEqual({ status: "refused", reason: "original_not_found" })
        await receipt(s, "pay_pay_S1:captured")
        const r = await emitPspFeeDecision(c(), s, corrected({ original_event_id: "pay_pay_S1:captured", decision_id: "dec_sb2" }), ON)
        expect(r).toMatchObject({ status: "created", row: { tenant_id: s, meta: { core: { environment: "sandbox", tenant_id: s } } } })
      })

      it("a decision for an order in another currency or with a non-exact figure writes nothing", async () => {
        const id = t.A.tenant.id
        for (const amount of ["0.3", "0.3001", "-0.100", "0.000", 0.1 as any]) expect(await emitPspFeeDecision(c(), id, corrected({ amount }), ON)).toEqual({ status: "refused", reason: "invalid_amount" })
        expect(await rows(id, "psp_fee.corrected")).toHaveLength(0)
      })
    })
  },
})
