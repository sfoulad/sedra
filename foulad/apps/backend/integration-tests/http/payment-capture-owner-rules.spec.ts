import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, MedusaError, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitPaymentCaptured } from "../../src/lib/foulad/erp/emit"
import { recordCommerceEvent } from "../../src/lib/foulad/office-commerce"
import { capturePaymentGuarded, closeAttemptNotCaptured, installPaymentCaptureGuard, reconcileOpenCaptures } from "../../src/lib/foulad/payment-capture-guard"
import * as inquiry from "../../src/lib/foulad/payment-capture-inquiry"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import captureSweepJob from "../../src/jobs/payment-capture-reconcile"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { BUSINESS_MEMORY_MODULE } from "../../src/modules/business-memory"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import SandboxProvider from "../../src/modules/payment-sandbox/service"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(480 * 1000)
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

jest.mock("../../src/lib/foulad/payment-capture-inquiry", () => {
  const real = jest.requireActual("../../src/lib/foulad/payment-capture-inquiry")
  return { ...real, inquireProviderCapture: jest.fn(), isGatewayProvider: jest.fn(() => true) }
})
jest.mock("../../src/lib/foulad/capabilities/office", () => ({ ...jest.requireActual("../../src/lib/foulad/capabilities/office"), officeEnabled: jest.fn(async () => true) }))

/**
 * Owner rules for payment capture on real PostgreSQL, SANDBOX and synthetic records only: no provider is contacted (the capture call and the
 * inquiry are scripted fakes). Keyless captures, the recovery sweep switches, two-person resolution of uncertain captures, crash and replay of
 * payment.captured, and a recovery queue longer than one run.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer, api }) => {
    describe("payment capture owner rules", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const mp = () => c().resolve(MERCHANT_PAYMENTS_MODULE) as any
      const t: Record<string, any> = {}
      let n = 0

      // The fake provider. `held` is the money it "took"; `answers` overrides what the inquiry says for a payment.
      const held: Record<string, number> = {}
      const asked: string[] = []
      const script: Record<string, string[]> = {}
      const answers: Record<string, "unknown" | "captured" | "not_captured"> = {}
      const askedProvider = (ref: string) => asked.filter((x) => x === ref).length

      const order = async (tenant: any) => (await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })).result as any
      const authorized = async (tenant: any, tag: string, amount = 11) => {
        const o = await order(tenant)
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await c().resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: o.id }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const session = await paymentSvc.createPaymentSession(pc.id, { provider_id: SANDBOX_PROVIDER_ID, currency_code: "bhd", amount, data: { capture: "manual", ref: tag }, context: {} })
        const p = await paymentSvc.authorizePaymentSession(session.id, {})
        return { id: p.id as string, ref: tag, order: o.id as string }
      }
      const cap = (tenant: any, p: { id: string }, o: { amount?: string; key?: string } = {}) =>
        capturePaymentGuarded(c(), { paymentId: p.id, amount: o.amount, idempotencyKey: o.key, capturedBy: "user_or", entryPoint: "approval", tenantId: tenant.tenant.id })
      const captures = async (id: string) => (await pg().raw(`select id, amount::text as amount from capture where payment_id = ? and deleted_at is null`, [id])).rows as any[]
      const attempts = async (id: string) => (await pg().raw(`select id, state, resolution, reconcile_count from foulad_payment_capture_attempt where payment_id = ? and deleted_at is null order by attempt_no`, [id])).rows as any[]
      const audits = async (capability: string, tenant: any) => (await pg().raw(`select actor_id, status, error, input_redacted from foulad_audit_log where capability = ? and tenant_id = ?`, [capability, tenant.tenant.id])).rows as any[]
      /** A capture whose provider answer was lost and that the provider cannot currently answer for: `uncertain`. */
      const uncertain = async (tenant: any, tag: string, providerTook = true) => {
        const p = await authorized(tenant, tag)
        script[p.ref] = [providerTook ? "lose_response" : "timeout"]
        await expect(cap(tenant, p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
        answers[p.ref] = "unknown"
        const [a] = await attempts(p.id)
        expect(a.state).toBe("uncertain")
        return { ...p, attempt: a.id as string }
      }

      const person = (tenant: any, name: string, role = "owner", type: "user" | "api_client" = "user") => ({ type, id: `${type === "user" ? "user" : "apicl"}_res_${name}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: role } }) as any
      const run = (tenant: any, actor: any, capability: string, input: any) =>
        invoke(c(), actor, { capability, tenant: tenant.tenant.handle, input, idempotency_key: `it-res-${++n}-${Date.now()}` } as any, { channel: "test" } as any) as Promise<any>
      const propose = (tenant: any, actor: any, attempt: string, o: any = {}) => run(tenant, actor, "payments.capture_resolutions.propose", { attempt_id: attempt, outcome: "captured", evidence_source: "provider_portal", evidence_reference: "PORTAL-REF-1", evidence_note: "seen in the provider portal", ...o })
      const approve = (tenant: any, actor: any, id: string, o: any = {}) => run(tenant, actor, "payments.capture_resolutions.approve", { resolution_id: id, note: "checked the evidence", ...o })
      const reason = (r: any) => r.error?.details?.reason ?? r.error?.code

      beforeAll(async () => {
        setRootContainer(c())
        installPaymentCaptureGuard(c())
        for (const h of ["a", "b", "solo"]) {
          t[h] = await provisionTenant(c(), { handle: `rules-${h}`, name: `rules-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
        const member = (tenant: any, name: string, role: string) => c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: tenant.tenant.id, actor_type: "user", actor_id: `user_res_${name}`, role })
        for (const name of ["a", "b"]) await member(t.a, name, "owner")
        for (const name of ["mgr", "mgr2"]) await member(t.a, name, "manager")
        await member(t.b, "bowner", "owner")
        await member(t.b, "bmgr", "manager")
        await member(t.solo, "solo", "owner")
        jest.spyOn(SandboxProvider.prototype, "capturePayment").mockImplementation(async (input: any) => {
          const ref = String(input.data?.ref ?? "")
          asked.push(ref)
          const step = script[ref]?.shift() ?? "ok"
          if (step === "timeout") throw Object.assign(new Error("provider timeout"), { code: "ETIMEDOUT" })
          held[ref] = (held[ref] ?? 0) + 1
          if (step === "lose_response") throw Object.assign(new Error("response lost"), { code: "ETIMEDOUT" })
          if (step === "refuse") throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "declined")
          return { data: { ...input.data, state: "captured" } }
        })
        ;(inquiry.inquireProviderCapture as jest.Mock).mockImplementation(async (_c: any, p: any) => {
          const ref = String(p.data?.ref ?? "")
          const state = answers[ref] ?? ((held[ref] ?? 0) > 0 ? "captured" : "not_captured")
          return state === "unknown" ? { state, detail: "provider_unreachable" } : { state, provider_ref: `prov_${ref}` }
        })
      })
      afterAll(() => jest.restoreAllMocks())

      describe("a capture without an idempotency key", () => {
        it("of part of a payment is refused before anything happens; of the whole authorised amount it captures once, however often", async () => {
          const p = await authorized(t.a, "kl_1")
          await expect(cap(t.a, p, { amount: "4.000" })).rejects.toMatchObject({ code: "invalid_input", details: { reason: "capture_key_required" } })
          expect(await captures(p.id)).toHaveLength(0)
          expect(await attempts(p.id)).toHaveLength(0)
          expect(askedProvider(p.ref)).toBe(0)
          const res = await Promise.allSettled(Array.from({ length: 4 }, () => cap(t.a, p, { amount: "11.000" })))
          expect(res.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1)
          expect(await captures(p.id)).toHaveLength(1)
          expect(askedProvider(p.ref)).toBe(1)
        })

        it("on the admin route a part capture needs the Idempotency-Key header, and a repeat with it captures once", async () => {
          const p = await authorized(t.a, "kl_admin")
          const users: any = c().resolve(Modules.USER)
          const u = await users.createUsers({ email: "capture-admin@example.test" })
          await c().resolve(TENANT_MODULE).createPlatformAdmins({ user_id: u.id })
          const secret = (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
          const token = generateJwtToken({ actor_id: u.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: u.id } }, { secret, expiresIn: "1h" } as any)
          const post = (headers: Record<string, string>) => api.post(`/admin/payments/${p.id}/capture`, { amount: 4 }, { headers: { authorization: `Bearer ${token}`, ...headers }, validateStatus: () => true })
          const bare = await post({})
          expect(bare.status).toBe(400)
          expect(bare.data).toMatchObject({ code: "capture_key_required" })
          expect(await captures(p.id)).toHaveLength(0)
          const first = await post({ "idempotency-key": "admin-part-1" })
          expect(first.status).toBe(200)
          const again = await post({ "idempotency-key": "admin-part-1" })
          expect(again.status).toBe(200)
          expect(await captures(p.id)).toHaveLength(1)
        })
      })

      describe("the recovery sweep is off unless switched on", () => {
        it("the job does nothing by default or when killed, and reconciles when enabled", async () => {
          const p = await uncertain(t.a, "sw_1")
          delete answers[p.ref]
          await pg().raw(`update foulad_payment_capture_attempt set started_at = now() - interval '2 hours', last_reconciled_at = null where id = ?`, [p.attempt])
          const saved = { ...process.env }
          try {
            delete process.env.SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED
            await captureSweepJob(c())
            expect((await attempts(p.id))[0].state).toBe("uncertain")
            process.env.SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED = "1"
            process.env.SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP = "1"
            await captureSweepJob(c())
            expect((await attempts(p.id))[0].state).toBe("uncertain")
            delete process.env.SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP
            await captureSweepJob(c())
            expect((await attempts(p.id))[0].state).toBe("succeeded")
          } finally {
            for (const k of ["SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED", "SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
          }
          expect(await captures(p.id)).toHaveLength(1)
        })
      })

      describe("resolving an uncertain capture takes two people and the provider", () => {
        it("a manager proposes; the proposer, a manager, a machine, an approval run and another business cannot approve; an owner can, once", async () => {
          const p = await uncertain(t.a, "res_1")
          const mgr = person(t.a, "mgr", "manager"), A = person(t.a, "a"), B = person(t.a, "b")
          // The provider does not confirm: no note or document makes it a capture.
          expect(reason(await propose(t.a, mgr, p.attempt))).toBe("provider_confirmation_required")
          delete answers[p.ref]
          const prop = await propose(t.a, A, p.attempt)
          expect(prop.status).toBe("success")
          const id = prop.data.resolution.resolution_id
          expect(reason(await propose(t.a, B, p.attempt, { evidence_reference: "OTHER-REF" }))).toBe("resolution_already_proposed")
          expect(reason(await approve(t.a, A, id))).toBe("cannot_approve_own_proposal")
          expect((await approve(t.a, mgr, id)).status).toBe("error")
          expect((await approve(t.a, person(t.a, "b", "owner", "api_client"), id)).status).toBe("error")
          expect((await approve(t.b, person(t.b, "bowner"), id)).error.code).toBe("not_found")
          expect((await propose(t.b, person(t.b, "bowner"), p.attempt)).error.code).toBe("not_found")
          // Still not captured, and the provider stops confirming between proposal and approval: nothing is recorded.
          answers[p.ref] = "unknown"
          expect(reason(await approve(t.a, B, id))).toBe("provider_confirmation_required")
          expect(await captures(p.id)).toHaveLength(0)
          delete answers[p.ref]
          const asks = askedProvider(p.ref)
          const done = await Promise.all([approve(t.a, B, id), approve(t.a, B, id)])
          expect(done.map((r) => r.status)).toEqual(["success", "success"])
          expect(askedProvider(p.ref)).toBe(asks)                                   // never asked to capture again
          expect(await captures(p.id)).toHaveLength(1)
          expect((await attempts(p.id))[0]).toMatchObject({ state: "succeeded" })
          expect((await approve(t.a, person(t.a, "a"), id)).status).toBe("error")
          expect((await audits("payments.capture.resolution_proposed", t.a)).some((x) => x.actor_id === A.id)).toBe(true)
          expect((await audits("payments.capture.resolution_approved", t.a)).some((x) => x.actor_id === B.id)).toBe(true)
          const refused = (await audits("payments.capture.resolution_refused", t.a)).map((x) => x.error)
          expect(refused).toEqual(expect.arrayContaining(["provider_confirmation_required", "cannot_approve_own_proposal"]))
        })

        it("an AI can only propose: a person accepts it and becomes the proposer, and cannot then approve it", async () => {
          const p = await uncertain(t.a, "res_ai")
          delete answers[p.ref]
          const ai = person(t.a, "ai", "owner", "api_client"), A = person(t.a, "a"), B = person(t.a, "b")
          const prop = await propose(t.a, ai, p.attempt)
          expect(prop.status).toBe("pending_approval")
          expect(await mp().listPaymentCaptureResolutions({ attempt_id: p.attempt })).toHaveLength(0)
          await decideApproval(c(), A, prop.approval_id, "approve")
          const [row] = await mp().listPaymentCaptureResolutions({ attempt_id: p.attempt })
          expect(row).toMatchObject({ state: "proposed", proposed_by: A.id, proposed_via: { type: "api_client", id: ai.id } })
          expect((await approve(t.a, ai, row.id)).status).toBe("error")
          expect(reason(await approve(t.a, A, row.id))).toBe("cannot_approve_own_proposal")
          expect(await captures(p.id)).toHaveLength(0)
          expect((await approve(t.a, B, row.id)).status).toBe("success")
          expect(await captures(p.id)).toHaveLength(1)
        })

        it("a business with no second approver cannot propose", async () => {
          const p = await uncertain(t.solo, "res_solo")
          delete answers[p.ref]
          expect(reason(await propose(t.solo, person(t.solo, "solo"), p.attempt))).toBe("no_independent_approver")
          expect(await captures(p.id)).toHaveLength(0)
        })

        it("not captured: refused while the provider shows the money; without the provider it needs financial evidence and the approver's verification", async () => {
          const A = person(t.a, "a"), B = person(t.a, "b")
          const took = await uncertain(t.a, "res_nc_took")
          delete answers[took.ref]
          expect(reason(await propose(t.a, A, took.attempt, { outcome: "not_captured", evidence_source: "bank_statement" }))).toBe("provider_shows_capture")

          const p = await uncertain(t.a, "res_nc", false)
          expect(reason(await propose(t.a, A, p.attempt, { outcome: "not_captured", evidence_source: "provider_inquiry" }))).toBe("evidence_required")
          const prop = await propose(t.a, A, p.attempt, { outcome: "not_captured", evidence_source: "bank_statement", evidence_reference: "STMT-2027-01" })
          const id = prop.data.resolution.resolution_id
          expect(reason(await approve(t.a, B, id))).toBe("evidence_required")
          const asks = askedProvider(p.ref)
          expect((await approve(t.a, B, id, { verification_reference: "checked bank statement line 14" })).status).toBe("success")
          expect((await attempts(p.id))[0]).toMatchObject({ state: "failed", resolution: `resolved_not_captured:${id}` })
          expect(await captures(p.id)).toHaveLength(0)
          expect(askedProvider(p.ref)).toBe(asks)                                   // nothing is retried
          // A later capture is a new, deliberate request, and happens once.
          await cap(t.a, p)
          expect(await captures(p.id)).toHaveLength(1)
        })

        it("a rejected proposal changes nothing and another can be made; a proposal overtaken by recovery is superseded", async () => {
          const A = person(t.a, "a"), B = person(t.a, "b")
          const p = await uncertain(t.a, "res_rej")
          delete answers[p.ref]
          const first = (await propose(t.a, A, p.attempt)).data.resolution.resolution_id
          expect((await run(t.a, B, "payments.capture_resolutions.reject", { resolution_id: first, note: "wrong reference" })).status).toBe("success")
          expect((await attempts(p.id))[0].state).toBe("uncertain")
          expect(reason(await approve(t.a, B, first))).toBe("resolution_already_decided")
          const second = (await propose(t.a, A, p.attempt, { outcome: "captured", evidence_reference: "PORTAL-REF-2" })).data.resolution.resolution_id
          await pg().raw(`update foulad_payment_capture_attempt set started_at = now() - interval '2 hours', last_reconciled_at = null where id = ?`, [p.attempt])
          await reconcileOpenCaptures(c())
          const done = await approve(t.a, B, second)
          expect(done.status).toBe("success")                                          // it agrees with what recovery recorded
          expect(await captures(p.id)).toHaveLength(1)
          const list = await run(t.a, B, "payments.capture_resolutions.list", {})
          expect(list.data.open_captures.some((x: any) => x.attempt_id === p.attempt)).toBe(false)
        })
      })

      describe("a recorded part capture is never removed, and open captures block money going back", () => {
        const gateway = (on: boolean) => (inquiry.isGatewayProvider as jest.Mock).mockImplementation(() => on)
        afterEach(() => gateway(true))
        /** A part capture Medusa finished, whose attempt was never closed (the process died on the last write). */
        const stranded = async (tag: string) => {
          const p = await authorized(t.a, tag)
          const service = mp()
          const real = service.updatePaymentCaptureAttempts.bind(service)
          const crash = jest.spyOn(service, "updatePaymentCaptureAttempts").mockImplementation(async (d: any) => { if (d.state === "succeeded") throw new Error("process died"); return real(d) })
          await expect(cap(t.a, p, { amount: "4.000", key: `part-${tag}` })).rejects.toThrow()
          crash.mockRestore()
          await pg().raw(`update foulad_payment_capture_attempt set started_at = now() - interval '2 hours' where payment_id = ?`, [p.id])
          const [a] = await attempts(p.id)
          expect(a.state).not.toBe("succeeded")
          expect(await captures(p.id)).toHaveLength(1)
          return { ...p, attempt: a.id as string }
        }
        const notCaptured = { outcome: "not_captured", evidence_source: "bank_statement" }
        const refund = (p: { id: string }) => c().resolve(Modules.PAYMENT).refundPayment({ payment_id: p.id, amount: 1 })

        it("offline: not captured is refused, the attempt is closed as captured and the row stays", async () => {
          gateway(false)
          const p = await stranded("part_offline")
          answers[p.ref] = "not_captured"
          await expect(refund(p)).rejects.toMatchObject({ details: { reason: "capture_unresolved" } })
          await expect(refundPaymentWorkflow(c()).run({ input: { payment_id: p.id, amount: 1 } })).rejects.toMatchObject({ message: expect.stringContaining("not resolved yet") })
          expect(reason(await propose(t.a, person(t.a, "a"), p.attempt, notCaptured))).toBe("capture_recorded")
          expect((await attempts(p.id))[0].state).toBe("succeeded")
          expect(await captures(p.id)).toHaveLength(1)
          await refund(p)
        })

        it("gateway: not captured is refused whatever the provider says, and the row stays", async () => {
          const p = await stranded("part_gateway")
          for (const answer of ["unknown", "not_captured"] as const) {
            answers[p.ref] = answer
            expect(reason(await propose(t.a, person(t.a, "a"), p.attempt, notCaptured))).toBe("capture_recorded")
          }
          await pg().raw(`update foulad_payment_capture_attempt set last_reconciled_at = null where id = ?`, [p.attempt])
          await reconcileOpenCaptures(c())
          expect((await attempts(p.id))[0].state).toBe("uncertain")
          await expect(closeAttemptNotCaptured(c(), { ...(await mp().retrievePaymentCaptureAttempt(p.attempt)) }, "x")).rejects.toMatchObject({ details: { reason: "capture_recorded" } })
          expect(await captures(p.id)).toHaveLength(1)
          await expect(refund(p)).rejects.toMatchObject({ details: { reason: "capture_unresolved" } })
          await expect(refundPaymentWorkflow(c()).run({ input: { payment_id: p.id, amount: 1 } })).rejects.toMatchObject({ message: expect.stringContaining("not resolved yet") })
          expect(reason(await run(t.a, person(t.a, "a"), "orders.cancel", { order_id: p.order, reason: "customer asked" }))).toBe("capture_unresolved")
          const users: any = c().resolve(Modules.USER)
          const u = await users.createUsers({ email: "cancel-admin@example.test" })
          await c().resolve(TENANT_MODULE).createPlatformAdmins({ user_id: u.id })
          const secret = (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
          const token = generateJwtToken({ actor_id: u.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: u.id } }, { secret, expiresIn: "1h" } as any)
          const res = await api.post(`/admin/orders/${p.order}/cancel`, {}, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
          expect(res.data).toMatchObject({ code: "capture_unresolved" })
          const back = await api.post(`/admin/payments/${p.id}/refund`, { amount: 1 }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
          expect(back.data).toMatchObject({ code: "capture_unresolved" })
        })

        it("the approver's reference must be their own, and a decision that cannot be audited changes nothing", async () => {
          const p = await uncertain(t.a, "res_ref", false)
          const A = person(t.a, "a"), B = person(t.a, "b")
          const id = (await propose(t.a, A, p.attempt, { ...notCaptured, evidence_reference: "STMT-55" })).data.resolution.resolution_id
          expect(reason(await approve(t.a, B, id, { verification_reference: " stmt 55 " }))).toBe("verification_not_independent")
          const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
          const real = gov.createAuditLogs.bind(gov)
          const broken = jest.spyOn(gov, "createAuditLogs").mockImplementation(async (d: any) => { if (d.capability === "payments.capture.resolution_approval_started") throw new Error("audit store down"); return real(d) })
          expect(reason(await approve(t.a, B, id, { verification_reference: "own check, line 14" }))).toBe("audit_unavailable")
          broken.mockRestore()
          expect((await attempts(p.id))[0].state).toBe("uncertain")
          expect((await approve(t.a, B, id, { verification_reference: "own check, line 14" })).status).toBe("success")
        })
      })

      describe("payment.captured after a crash", () => {
        it("a crash after the event and before the attempt is closed: recovery announces it again and every consumer still has one effect", async () => {
          const p = await authorized(t.a, "crash_1")
          const bus = c().resolve(Modules.EVENT_BUS) as any
          const emit = jest.spyOn(bus, "emit")
          const announced = () => emit.mock.calls.flatMap((x: any[]) => [x[0]].flat()).filter((m: any) => m?.name === "payment.captured" && m?.data?.id === p.id).length
          const service = mp()
          const real = service.updatePaymentCaptureAttempts.bind(service)
          const crash = jest.spyOn(service, "updatePaymentCaptureAttempts").mockImplementation(async (d: any) => { if (d.state === "succeeded") throw new Error("process died") ; return real(d) })
          await expect(cap(t.a, p)).rejects.toThrow()
          crash.mockRestore()
          expect(await captures(p.id)).toHaveLength(1)
          expect((await attempts(p.id))[0].state).not.toBe("succeeded")
          const before = announced()
          expect(before).toBeGreaterThanOrEqual(1)
          await emitPaymentCaptured(c(), p.id, null, ON)
          await recordCommerceEvent(c(), "payment.captured", { id: p.id })
          await pg().raw(`update foulad_payment_capture_attempt set started_at = now() - interval '2 hours', last_reconciled_at = null where payment_id = ?`, [p.id])
          await reconcileOpenCaptures(c())
          expect((await attempts(p.id))[0].state).toBe("succeeded")
          expect(announced()).toBeGreaterThan(before)                                  // delivery is at least once
          // Replays, including two at the same instant.
          await Promise.all([1, 2, 3, 4].flatMap(() => [emitPaymentCaptured(c(), p.id, null, ON), recordCommerceEvent(c(), "payment.captured", { id: p.id })]))
          const rows = async (sql: string, args: any[]) => (await pg().raw(sql, args)).rows
          expect(await rows(`select 1 from foulad_erp_outbox where type = 'payment.captured' and source_id = ? and deleted_at is null`, [p.id])).toHaveLength(1)
          expect(await c().resolve(BUSINESS_MEMORY_MODULE).listBusinessActivities({ tenant_id: t.a.tenant.id, action: "payment_received", entity_id: p.id })).toHaveLength(1)
          expect(await captures(p.id)).toHaveLength(1)
          expect(await c().resolve(Modules.ORDER).listOrderTransactions({ order_id: p.order, reference: "capture" })).toHaveLength(1)
          expect(askedProvider(p.ref)).toBe(1)
          emit.mockRestore()
        })
      })

      describe("a recovery queue longer than one run", () => {
        it("every one of 60 open attempts is reached in three runs of 25, and repeats add no audit rows", async () => {
          const ids: string[] = []
          const p0 = await authorized(t.b, "fair_0")
          for (let i = 0; i < 60; i++) {
            const id = `capatt_fair_${String(i).padStart(2, "0")}`
            const p = i === 0 ? p0 : await authorized(t.b, `fair_${i}`)
            answers[p.ref] = "unknown"
            await mp().createPaymentCaptureAttempts({ id, tenant_id: t.b.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "uncertain", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 86_400_000 + i * 1000) })
            ids.push(id)
          }
          // Only these attempts are in the queue.
          await pg().raw(`update foulad_payment_capture_attempt set state = 'failed' where state in ('in_flight', 'uncertain') and not (id = any(?))`, [ids])
          const counts = async () => (await pg().raw(`select reconcile_count from foulad_payment_capture_attempt where id = any(?) order by id`, [ids])).rows.map((r: any) => Number(r.reconcile_count))
          const runs = async (k: number, at: number) => { const out: any[] = []; for (let i = 0; i < k; i++) out.push(await reconcileOpenCaptures(c(), new Date(at), { cooldownMs: 60_000 })); return out }
          const first = await runs(3, Date.now())
          expect(first.map((r) => r.checked)).toEqual([25, 25, 10])
          expect(await counts()).toEqual(Array(60).fill(1))
          const logged = async () => (await audits("payments.capture.uncertain", t.b)).filter((x) => String(x.input_redacted?.attempt_id).startsWith("capatt_fair_")).length
          expect(await logged()).toBe(60)
          const due = () => pg().raw(`update foulad_payment_capture_attempt set last_reconciled_at = now() - interval '1 hour' where id = any(?)`, [ids])
          await due()
          await runs(3, Date.now())
          expect(await counts()).toEqual(Array(60).fill(2))
          expect(await logged()).toBe(60)
          // A kill switch stops a run between two attempts.
          let left = 2
          await due()
          const stopped = await reconcileOpenCaptures(c(), new Date(), { cooldownMs: 60_000, halted: () => left-- <= 0 })
          expect(stopped.checked).toBe(2)
        })
      })
    })
  },
})
