import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * customers.relationship.set and customers.history on real Postgres through the pipeline: block, unblock and consent withdrawal with
 * a reason (en/ar message when missing), consent can never be given by staff, an erased record stays erased, AI only proposes (a
 * person approves and it runs as that person), vendor seats, viewers and managers without customers.manage are refused, tenant
 * isolation (404 / 403 for another business), and the history lists field names and reason codes, never note text or contacts.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customer relationship controls", () => {
      let tA: string, tB: string
      let n = 0
      const mem = (t: string, role: any, id = `user_rc_${role}`, extra: any = {}) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t]: role }, ...extra })
      const call = (actor: any, tenant: string, capability: string, input: any, opts: { dry_run?: boolean } = {}) =>
        invoke(getContainer(), actor, { capability, tenant, input, idempotency_key: `it-rc-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "app" }) as Promise<any>
      const set = (actor: any, tenant: string, input: any, opts: any = {}) => call(actor, tenant, "customers.relationship.set", input, opts)
      const customers = () => getContainer().resolve(Modules.CUSTOMER) as any
      const rel = async (tenant: string, customerId: string) => ((await (getContainer().resolve(TENANT_MODULE) as any).listCustomerRelationships({ tenant_id: tenant, customer_id: customerId }, { take: 1 }))[0])
      const link = (tenant: string, customerId: string) => getContainer().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant }, [Modules.CUSTOMER]: { customer_id: customerId } })
      async function shopper(tenant: string, email: string) {
        const [cu] = await customers().createCustomers([{ email, first_name: "Lina", has_account: true }])
        await link(tenant, cu.id)
        return cu
      }

      beforeEach(async () => {
        const c = getContainer()
        tA = (await provisionTenant(c, { handle: `rca${Date.now()}`, name: "Shop A" })).tenant.id
        tB = (await provisionTenant(c, { handle: `rcb${Date.now()}`, name: "Shop B" })).tenant.id
      })

      it("blocks, unblocks and withdraws consent with a reason; consent is never given by staff", async () => {
        const cu = await shopper(tA, "lina@example.com")
        const m = mem(tA, "manager")
        const noReason = await set(m, tA, { customer_id: cu.id, status: "blocked" })
        expect(noReason.error).toMatchObject({ code: "invalid_input", details: { reason: "reason_required" } })
        expect(noReason.error.user_message.ar).toMatch(/\S/)
        expect(noReason.error.user_message.en).toMatch(/reason/i)

        const blocked = await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "abuse" })
        expect(blocked.ok).toBe(true)
        expect(blocked.data.relationship.status).toBe("blocked")
        expect((await rel(tA, cu.id)).status).toBe("blocked")
        const got = await call(m, tA, "customers.get", { customer_id: cu.id })
        expect(got.data.relationship.status).toBe("blocked")

        const unblocked = await set(m, tA, { customer_id: cu.id, status: "active" })
        expect(unblocked.data.relationship.status).toBe("active")

        // The customer gave consent on their own (account preferences); staff can only withdraw it.
        await (getContainer().resolve(TENANT_MODULE) as any).updateCustomerRelationships({ id: (await rel(tA, cu.id)).id, marketing_consent: true, consent_source: "customer" })
        const give = await set(m, tA, { customer_id: cu.id, marketing_consent: true, reason: "other" })
        expect(give.error.code).toBe("invalid_input") // only the literal false is accepted
        expect((await rel(tA, cu.id)).marketing_consent).toBe(true)
        const withdraw = await set(m, tA, { customer_id: cu.id, marketing_consent: false, reason: "customer_request" })
        expect(withdraw.data.relationship.marketing_consent).toBe(false)
        const r = await rel(tA, cu.id)
        expect(r).toMatchObject({ marketing_consent: false, consent_source: "staff:user_rc_manager" })

        const prefs = await set(m, tA, { customer_id: cu.id, communication_preferences: { sms: false } })
        expect(prefs.data.relationship.communication_preferences).toMatchObject({ sms: false })
        const dry = await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "fraud_risk" }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect((await rel(tA, cu.id)).status).toBe("active")
        const empty = await set(m, tA, { customer_id: cu.id })
        expect(empty.error.code).toBe("invalid_input")
      })

      it("an erased customer cannot be blocked or unblocked back to active", async () => {
        const cu = await shopper(tA, "erased@example.com")
        const m = mem(tA, "manager")
        await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "other" })
        await (getContainer().resolve(TENANT_MODULE) as any).updateCustomerRelationships({ id: (await rel(tA, cu.id)).id, status: "erased" })
        const r = await set(m, tA, { customer_id: cu.id, status: "active" })
        expect(r.error).toMatchObject({ code: "conflict", details: { reason: "customer_erased" } })
        expect((await rel(tA, cu.id)).status).toBe("erased")
      })

      it("an erased customer is refused on every write, including no relationship row, notes, channels, classification and dry run", async () => {
        const cu = await shopper(tA, "erased2@example.com")
        await customers().updateCustomers(cu.id, { metadata: { sedra_erased_at: new Date().toISOString() } })
        const m = mem(tA, "manager")
        const gone = { code: "conflict", details: { reason: "customer_erased" } }
        // No relationship row exists (the erased marker lives on the customer record only): nothing is created.
        expect((await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "other" })).error).toMatchObject(gone)
        expect((await set(m, tA, { customer_id: cu.id, status: "active" })).error).toMatchObject(gone)
        expect((await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "other" }, { dry_run: true })).error).toMatchObject(gone)
        expect((await set(m, tA, { customer_id: cu.id, communication_preferences: { sms: false } })).error).toMatchObject(gone)
        expect((await set(m, tA, { customer_id: cu.id, marketing_consent: false, reason: "other" })).error).toMatchObject(gone)
        expect((await call(m, tA, "customers.notes.update", { customer_id: cu.id, notes: "free text" })).error).toMatchObject(gone)
        expect((await call(m, tA, "customers.notes.update", { customer_id: cu.id, notes: "x" }, { dry_run: true })).error).toMatchObject(gone)
        expect((await call(m, tA, "customers.kind.set", { customer_id: cu.id, kind: "retail" })).error).toMatchObject(gone)
        expect((await call(m, tA, "customers.contact.update", { customer_id: cu.id, first_name: "X" })).error).toMatchObject(gone)
        expect(await rel(tA, cu.id)).toBeUndefined()
      })

      it("staff can switch a channel off but never on, and a client cannot name the consent source", async () => {
        const cu = await shopper(tA, "chan@example.com")
        const m = mem(tA, "manager")
        expect((await set(m, tA, { customer_id: cu.id, communication_preferences: { sms: true } })).error.code).toBe("invalid_input")
        expect((await set(m, tA, { customer_id: cu.id, marketing_consent: false, reason: "other", consent_source: "customer" })).error.code).toBe("invalid_input")
        expect((await set(m, tA, { customer_id: cu.id, communication_preferences: { email: false } })).ok).toBe(true)
        expect((await rel(tA, cu.id)).communication_preferences).toMatchObject({ email: false })
      })

      it("vendor seats, viewers, operators and a manager without customers.manage are refused", async () => {
        const cu = await shopper(tA, "perm@example.com")
        const input = { customer_id: cu.id, status: "blocked", reason: "abuse" }
        expect((await set(mem(tA, "manager", "user_rc_vendor", { vendorScopes: { [tA]: "vendor_1" } }), tA, input)).error.code).toBe("forbidden")
        expect((await set(mem(tA, "viewer"), tA, input)).error.code).toMatch(/forbidden/)
        expect((await set(mem(tA, "operator"), tA, input)).error.code).toMatch(/forbidden/)
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const t = await tenants.retrieveTenant(tA)
        await tenants.updateTenants({ id: tA, settings: { ...(t.settings ?? {}), permission_overrides: { "customers.manage": { user_rc_nomanage: false } } } })
        const noPerm = await set(mem(tA, "manager", "user_rc_nomanage"), tA, input)
        expect(noPerm.error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission", permission: "customers.manage" } })
        const hist = await call(mem(tA, "operator"), tA, "customers.history", { customer_id: cu.id })
        expect(hist.error.code).toMatch(/forbidden/)
        expect((await rel(tA, cu.id))?.status ?? "active").toBe("active")
      })

      it("an AI assistant only proposes; a person approves and it runs as that person", async () => {
        const cu = await shopper(tA, "ai@example.com")
        const ai = { type: "api_client" as const, id: "client_rc_1", scopes: "*" as const, platformAdmin: false, memberships: { [tA]: "manager" as const } }
        const p = await set(ai, tA, { customer_id: cu.id, status: "blocked", reason: "chargeback_risk" })
        expect(p.status).toBe("pending_approval")
        expect((await rel(tA, cu.id))?.status ?? "active").toBe("active")
        const decided: any = await decideApproval(getContainer(), mem(tA, "owner", "user_rc_owner2"), p.approval_id, "approve")
        expect(decided.status).toBe("executed")
        expect((await rel(tA, cu.id)).status).toBe("blocked")
        expect((await rel(tA, cu.id)).updated_by).toBe("user:user_rc_owner2")
        // The stored outcome, which the proposing assistant can read, carries no contact values.
        expect(JSON.stringify(decided.result)).not.toContain("ai@example.com")
        const seen = await call(ai, tA, "approvals.list", { status: "executed" })
        expect(JSON.stringify(seen.data)).not.toContain("ai@example.com")
      })

      it("isolation: another business's manager gets 404 or 403, never the record", async () => {
        const cu = await shopper(tA, "iso@example.com")
        const mB = mem(tB, "manager", "user_rc_b")
        expect((await set(mB, tB, { customer_id: cu.id, status: "blocked", reason: "abuse" })).error.code).toBe("not_found")
        expect((await set(mB, tA, { customer_id: cu.id, status: "blocked", reason: "abuse" })).error.code).toMatch(/forbidden/)
        expect((await call(mB, tB, "customers.history", { customer_id: cu.id })).error.code).toBe("not_found")
        expect((await call(mB, tA, "customers.history", { customer_id: cu.id })).error.code).toMatch(/forbidden/)
        expect(await rel(tA, cu.id)).toBeUndefined()
        expect(await rel(tB, cu.id)).toBeUndefined()
      })

      it("history lists what changed, with reason codes and who, and never the note text; it stays inside the business", async () => {
        const cu = await shopper(tA, "hist@example.com")
        const m = mem(tA, "manager")
        const ownerA = mem(tA, "owner", "user_rc_ownerh")
        const secret = "calls at midnight about discount"
        expect((await call(mem(tA, "operator"), tA, "customers.notes.update", { customer_id: cu.id, notes: secret })).error.code).toMatch(/forbidden/)
        await call(m, tA, "customers.notes.update", { customer_id: cu.id, notes: secret })
        await call(m, tA, "customers.kind.set", { customer_id: cu.id, kind: "retail", reason: "free text with a private detail" })
        await set(m, tA, { customer_id: cu.id, status: "blocked", reason: "abuse" })
        await set(m, tA, { customer_id: cu.id, status: "active" })
        await (getContainer().resolve(TENANT_MODULE) as any).updateCustomerRelationships({ id: (await rel(tA, cu.id)).id, marketing_consent: true, consent_source: "customer" })
        await set(ownerA, tA, { customer_id: cu.id, marketing_consent: false, reason: "customer_request" })
        // Withdrawing again changes nothing and adds no event.
        await set(ownerA, tA, { customer_id: cu.id, marketing_consent: false, reason: "customer_request" })
        // The same customer is also a customer of B; B's changes never show in A's history.
        await link(tB, cu.id)
        await set(mem(tB, "manager", "user_rc_b2"), tB, { customer_id: cu.id, status: "blocked", reason: "fraud_risk" })

        const h = await call(m, tA, "customers.history", { customer_id: cu.id })
        expect(h.ok).toBe(true)
        expect(h.data.current).toMatchObject({ status: "active", marketing_consent: false })
        const evs = h.data.events
        expect(evs.length).toBe(5)
        expect(evs[0]).toMatchObject({ type: "relationship", consent_withdrawn: true, reason: "customer_request", by: { type: "person", id: "user_rc_ownerh" } })
        expect(evs[1]).toMatchObject({ status_change: "unblocked" })
        expect(evs[2]).toMatchObject({ status_change: "blocked", reason: "abuse" })
        expect(evs[3]).toMatchObject({ type: "classification" })
        expect(evs[3].reason).toBeUndefined()
        expect(evs[4].fields).toEqual(["notes"])
        expect(evs.every((e: any) => e.label.en && e.label.ar)).toBe(true)
        const text = JSON.stringify(h.data)
        expect(text).not.toContain(secret)
        expect(text).not.toContain("hist@example.com")
        expect(text).not.toContain("fraud_risk")
        expect(text).not.toContain("private detail")
        // Paging: one event, then the rest through before.
        const p1 = await call(m, tA, "customers.history", { customer_id: cu.id, limit: 2 })
        expect(p1.data.events).toHaveLength(2)
        expect(p1.data.next_cursor).toBeTruthy()
        const p2 = await call(m, tA, "customers.history", { customer_id: cu.id, limit: 2, before: p1.data.next_cursor })
        expect(p2.data.events.map((e: any) => e.id)).toEqual(evs.slice(2, 4).map((e: any) => e.id))
        expect((await call(m, tA, "customers.history", { customer_id: cu.id, before: "nope" })).error.details.reason).toBe("invalid_cursor")
      })
    })
  },
})
