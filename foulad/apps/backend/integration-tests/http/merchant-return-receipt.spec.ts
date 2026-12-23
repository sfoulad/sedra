import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow, createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderReturned, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { returnedEventId } from "../../src/lib/foulad/erp/events"
import { orderCreditKey, withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(480 * 1000)

/**
 * Merchant staff confirm the physical receipt of a customer return (owner decision 2026-12-23): orders.returns.confirm_receipt.
 * Real PostgreSQL, real HTTP for people, SYNTHETIC businesses, customers and orders only (nothing is delivered anywhere).
 *
 * Covers: the permission (owner by design, manager/operator only by a per-person grant), customers, AI/MCP callers, devices and acting
 * administrators denied, another business's return an opaque 404, one stock movement and one audit row with the actor, replay with the
 * same key, a second receipt of received lines refused (409 already_received), over-receipt, partial receipts, concurrent receipts and a
 * receipt racing a refund under the canonical per-order credit lock, and the ERP credit note (event id ret_<id>:returned) stored once and
 * held when it would push the credits over the invoice.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
const CAP = "orders.returns.confirm_receipt"

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("merchant return receipt (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const who: Record<string, { id: string; token: string }> = {}
      const cust: Record<string, { id: string; token: string }> = {}
      const prod: Record<string, { variant: string; item: string }> = {}
      let n = 0
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const H = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true }) as any
      const store = (pk: string, tok?: string) => ({ headers: { "x-publishable-api-key": pk, ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, validateStatus: () => true }) as any

      const user = async (email: string) => (await createUsersWorkflow(c()).run({ input: { users: [{ email }] } as any })).result[0].id as string
      const makeCustomer = async (key: string) => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `rr-${key}-${Date.now()}@example.com`, first_name: key, has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        const token = generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any)
        return { id: cu.id as string, token }
      }
      const ownerActor = (tenantId: string) => ({ type: "user" as const, id: who.ownerA.id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })

      const stocked = async (item: string, location: string) => Number((await c().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: item, location_id: location }))[0]?.stocked_quantity)
      const locationOf = async (tenant: any) => tenant.stock_location_id as string

      /** A delivered order of `units` of the business's stocked product (invoice 11.000 per unit: 10.000 + 10% VAT), and the customer's return REQUEST of `req` units through the storefront. */
      const requested = async (h: "a" | "b", units = 2, req = units) => {
        const tenant = t[h]
        const p = prod[h]
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "rr@example.com", customer_id: cust[h].id, items: [{ variant_id: p.variant, title: "Widget", quantity: units, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = ?, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = ?, raw_shipped_quantity = ?::jsonb, delivered_quantity = ?, raw_delivered_quantity = ?::jsonb where item_id = ?`, [units, raw(units), units, raw(units), units, raw(units), o.items[0].id])
        const r = await api.post("/store/returns", { order_id: o.id, items: [{ id: o.items[0].id, quantity: req }], return_shipping: { option_id: tenant.return_option_id } }, store(tenant.publishable_key, cust[h].token))
        expect([r.status, r.data?.message]).toEqual([200, undefined])
        const { rows: [ret] } = await pg().raw(`select id, status, location_id from "return" where order_id = ? and deleted_at is null`, [o.id])
        return { orderId: o.id as string, item: o.items[0].id as string, returnId: ret.id as string, location: ret.location_id as string | null, tenant }
      }

      /** The capability over the real app route as a person (token) in the business `tenantId`. */
      // The pipeline rate-limits writes per actor (30/min, process-local): `who.ownerA`'s token stands for a rotating pool of owners of business A.
      const pool: string[] = []
      let rot = 0
      const asPool = (token?: string) => (token && token === who.ownerA.token && pool.length ? pool[rot++ % pool.length] : token)
      const receive = (token: string | undefined, rr: { returnId: string; item: string }, lines: Array<{ received?: number; damaged?: number; item?: string }>, key = `rr-${++n}-${Math.random().toString(36).slice(2)}`, tenantId = t.a.tenant.id, extra: any = {}) =>
        api.post(`/sedra/app/invoke/${CAP}`, { tenant: tenantId, input: { return_id: rr.returnId, lines: lines.map((l) => ({ item_id: l.item ?? rr.item, received_quantity: l.received ?? 0, damaged_quantity: l.damaged ?? 0 })) }, idempotency_key: key, ...extra }, H(asPool(token))) as Promise<any>
      /** A call that waited too long for the lock changed nothing and is retryable. */
      const settle = async (fn: () => Promise<any>) => { for (let i = 0; ; i++) { const r = await fn(); if (r.data?.error?.details?.reason === "refund_in_progress" && i < 8) continue; return r } }

      // A call that never answers (a deadlocked workflow) must fail the test, not hang the run.
      const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`no answer within ${ms} ms`)), ms))])
      const snap = async (rr: { orderId: string; returnId: string; item: string }) => {
        const q = async (sql: string, args: any[]) => (await pg().raw(sql, args)).rows[0]
        const level = await stocked(prod.a.item, t.a.stock_location_id)
        return {
          stock: level,
          status: (await q(`select status from "return" where id = ?`, [rr.returnId])).status as string,
          received_at: (await q(`select received_at from "return" where id = ?`, [rr.returnId])).received_at as string | null,
          received: Number((await q(`select coalesce(sum(received_quantity), 0)::float8 as s from return_item where return_id = ?`, [rr.returnId])).s),
          damaged: Number((await q(`select coalesce(sum(damaged_quantity), 0)::float8 as s from return_item where return_id = ?`, [rr.returnId])).s),
          open_changes: Number((await q(`select count(*)::int as n from order_change where return_id = ? and deleted_at is null and status in ('pending', 'requested')`, [rr.returnId])).n),
          ledger: ((await q(`select metadata from "return" where id = ?`, [rr.returnId])).metadata?.sedra_receipts ?? []) as any[],
        }
      }
      const audits = async (status: string, tenantId = t.a.tenant.id) => (await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: tenantId, capability: CAP, status }, { take: 200 })) as any[]
      const outbox = async (rr: { orderId: string; returnId: string }) => (await pg().raw(`select event_id, type, status, payload from foulad_erp_outbox where deleted_at is null and tenant_id = ? and (payload->>'order_id' = ? or event_id = ?) order by event_id`, [t.a.tenant.id, rr.orderId, returnedEventId(rr.returnId)])).rows as any[]

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `ret-rcpt-${h}`, name: `ret-rcpt-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`ret-rcpt-${h}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: `Return ${h}`, price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: `ret-rcpt-return-${h}` }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t[h].region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
          })
          t[h].return_option_id = (result as any)[0].id
          cust[h] = await makeCustomer(h)
        }
        who.ownerA = { id: await user("owner@rr-a.bh"), token: "" }
        who.mgrNo = { id: await user("mgr-no@rr-a.bh"), token: "" }
        who.mgrYes = { id: await user("mgr-yes@rr-a.bh"), token: "" }
        who.opYes = { id: await user("op-yes@rr-a.bh"), token: "" }
        who.opNo = { id: await user("op-no@rr-a.bh"), token: "" }
        who.ownerSolo = { id: await user("owner-solo@rr-a.bh"), token: "" }
        for (let k = 0; k < 6; k++) who[`pool${k}`] = { id: await user(`pool${k}@rr-a.bh`), token: "" }
        who.viewer = { id: await user("viewer@rr-a.bh"), token: "" }
        who.ownerB = { id: await user("owner@rr-b.bh"), token: "" }
        const tenants: any = c().resolve(TENANT_MODULE)
        await tenants.createTenantMembers([
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.ownerA.id, role: "owner" },
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.ownerSolo.id, role: "owner" },
          ...[0, 1, 2, 3, 4, 5].map((k) => ({ tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who[`pool${k}`].id, role: "owner" })),
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.mgrNo.id, role: "manager" },
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.mgrYes.id, role: "manager" },
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.opYes.id, role: "operator" },
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.opNo.id, role: "operator" },
          { tenant_id: t.a.tenant.id, actor_type: "user", actor_id: who.viewer.id, role: "viewer" },
          { tenant_id: t.b.tenant.id, actor_type: "user", actor_id: who.ownerB.id, role: "owner" },
        ])
        // The owner grants the permission per person (settings.permission_overrides), exactly as the team screen does.
        const ta = await tenants.retrieveTenant(t.a.tenant.id)
        await tenants.updateTenants({ id: t.a.tenant.id, settings: { ...(ta.settings ?? {}), permission_overrides: { "orders.returns.receive": { [who.mgrYes.id]: true, [who.opYes.id]: true } } } })
        for (const k of Object.keys(who)) who[k].token = (await issueSession(c(), who[k].id, "email")).access_token
        for (let k = 0; k < 6; k++) pool.push(who[`pool${k}`].token)
        for (const h of ["a", "b"] as const) {
          const r: any = await invoke(c(), { type: "user", id: who.ownerA.id, scopes: "*", platformAdmin: false, memberships: { [t[h].tenant.id]: "owner" } } as any, { capability: "catalog.products.create", tenant: t[h].tenant.id, input: { title: `Widget ${h}`, variants: [{ sku: `RR-${h}`, price: 10, initial_stock: 100 }] }, idempotency_key: `rr-prod-${h}-aaaa` }, { channel: "app" })
          expect(r.ok).toBe(true)
          await c().resolve(Modules.PRODUCT).updateProducts(r.data.id, { status: "published" })
          const { data: [p] }: any = await c().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: r.data.id } })
          prod[h] = { variant: p.variants[0].id, item: p.variants[0].inventory_items[0].inventory_item_id }
        }
      })

      describe("who may confirm a receipt", () => {
        it("the owner confirms: stock back once, return received, actor + quantities + time in the ledger, one audit row with the person, one credit note event", async () => {
          const rr = await requested("a", 2)
          expect(rr.location).toBeNull() // a storefront request has no location: the receipt assigns the business's own
          const before = await snap(rr)
          const r = await receive(who.ownerSolo.token, rr, [{ received: 2 }], "rr-owner-ok-1")
          expect([r.status, r.data?.error]).toEqual([200, undefined])
          expect(r.data.data).toMatchObject({ return_id: rr.returnId, order_id: rr.orderId, fully_received: true, confirmed_by: { type: "user", id: who.ownerSolo.id } })
          const after = await snap(rr)
          expect(after).toMatchObject({ stock: before.stock + 2, status: "received", received: 2, damaged: 0, open_changes: 0 })
          expect(after.received_at).not.toBeNull()
          expect(after.ledger).toHaveLength(1)
          expect(after.ledger[0]).toMatchObject({ actor: { type: "user", id: who.ownerSolo.id }, request_id: r.data.meta.request_id })
          expect(after.ledger[0].lines).toEqual([expect.objectContaining({ item_id: rr.item, received_now: 2, damaged_now: 0 })])
          const rows = (await audits("success")).filter((a) => a.request_id === r.data.meta.request_id)
          expect(rows).toHaveLength(1)
          expect(rows[0]).toMatchObject({ actor_type: "user", actor_id: who.ownerSolo.id, tenant_id: t.a.tenant.id })
          expect(JSON.stringify(rows[0].input_redacted)).toContain(rr.returnId)
          expect(JSON.stringify(rows[0].result_summary)).toContain(rr.orderId)
          // Medusa's own order.return_received feeds the ERP credit note: stored once under the deterministic id, however often it is offered.
          const e1 = await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
          const e2 = await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
          expect(e1.status).not.toBe("skipped")
          void e2
          const credit = (await outbox(rr)).filter((x) => x.type === "order.returned")
          expect(credit.map((x) => x.event_id)).toEqual([returnedEventId(rr.returnId)])
        })

        it("a manager or operator WITHOUT the grant is denied (missing_permission), a viewer by role; nothing changes", async () => {
          const rr = await requested("a", 1)
          const before = await snap(rr)
          for (const k of ["mgrNo", "opNo"]) {
            const r = await receive(who[k].token, rr, [{ received: 1 }])
            expect([k, r.status, r.data.error.details.reason]).toEqual([k, 403, "missing_permission"])
          }
          const v = await receive(who.viewer.token, rr, [{ received: 1 }])
          expect(v.status).toBe(403)
          expect(await snap(rr)).toEqual(before)
        })

        it("a manager and an operator the owner granted the permission to (per person) can confirm", async () => {
          const r1 = await requested("a", 1)
          const a = await receive(who.mgrYes.token, r1, [{ received: 1 }])
          expect([a.status, a.data.error]).toEqual([200, undefined])
          const r2 = await requested("a", 1)
          const b = await receive(who.opYes.token, r2, [{ received: 1 }])
          expect([b.status, b.data.error]).toEqual([200, undefined])
          expect((await snap(r2)).ledger[0].actor.id).toBe(who.opYes.id)
        })

        it("a customer (even the order's owner) and an anonymous caller are refused; nothing changes", async () => {
          const rr = await requested("a", 1)
          const before = await snap(rr)
          for (const tok of [cust.a.token, undefined]) {
            const r = await receive(tok, rr, [{ received: 1 }])
            expect([401, 403]).toContain(r.status)
          }
          expect(await snap(rr)).toEqual(before)
        })

        it("AI assistants, integrations, devices and Sedra's own AI are refused on every channel, even with an owner's scopes; nothing changes", async () => {
          const rr = await requested("a", 1)
          const before = await snap(rr)
          const input = { return_id: rr.returnId, lines: [{ item_id: rr.item, received_quantity: 1 }] }
          const owner = { type: "user" as const, id: who.ownerA.id, scopes: "*" as const, platformAdmin: false, memberships: { [t.a.tenant.id]: "owner" as const } }
          const machines: Array<[string, any, any]> = [
            ["api_client on mcp", { ...owner, type: "api_client" }, "mcp"],
            ["api_client on rest", { ...owner, type: "api_client" }, "rest"],
            ["device", { ...owner, type: "device" }, "device"],
          ]
          for (const [label, actor, channel] of machines) {
            const r: any = await invoke(c(), actor, { capability: CAP, tenant: t.a.tenant.id, input, idempotency_key: `rr-machine-${label}-${++n}` }, { channel })
            expect([label, r.ok, r.error?.code]).toEqual([label, false, "forbidden"])
            const d: any = await invoke(c(), actor, { capability: CAP, tenant: t.a.tenant.id, input, dry_run: true }, { channel })
            expect([label, "dry", d.ok]).toEqual([label, "dry", false])
          }
          // A person's session reaching the handler through Sedra's own AI or the workflow engine channel is still refused (second line, in the handler).
          for (const channel of ["sedra_ai", "workflow", "mcp"] as const) {
            const r: any = await invoke(c(), owner, { capability: CAP, tenant: t.a.tenant.id, input, idempotency_key: `rr-chan-${channel}-${++n}` }, { channel })
            expect([channel, r.ok, r.error?.details?.reason]).toEqual([channel, false, "people_only"])
          }
          expect(await snap(rr)).toEqual(before)
        })

        it("an administrator acting as the business is refused, even holding a real owner membership", async () => {
          const rr = await requested("a", 1)
          const before = await snap(rr)
          const acting = { type: "user" as const, id: who.ownerA.id, scopes: "*" as const, platformAdmin: false, memberships: { [t.a.tenant.id]: "owner" as const }, actingAs: { grantId: "grant_x", tenantId: t.a.tenant.id } }
          const r: any = await invoke(c(), acting as any, { capability: CAP, tenant: t.a.tenant.id, input: { return_id: rr.returnId, lines: [{ item_id: rr.item, received_quantity: 1 }] }, idempotency_key: `rr-act-${++n}-aaaa` }, { channel: "app" })
          expect([r.ok, r.error?.details?.reason]).toEqual([false, "act_as_financial_write"])
          expect(await snap(rr)).toEqual(before)
        })

        it("another business's return is an opaque 404 (same body as a missing return); its owner cannot reach it, the other business sees nothing change", async () => {
          const rr = await requested("a", 1)
          const before = await snap(rr)
          // Owner of B, acting in B, names A's return.
          const foreign = await receive(who.ownerB.token, rr, [{ received: 1 }], undefined, t.b.tenant.id)
          const missing = await receive(who.ownerB.token, { returnId: "ret_does_not_exist", item: rr.item }, [{ received: 1 }], undefined, t.b.tenant.id)
          expect([foreign.status, missing.status]).toEqual([404, 404])
          expect(foreign.data.error.message).toBe(missing.data.error.message)
          expect(foreign.data.error.details ?? null).toEqual(missing.data.error.details ?? null)
          // Owner of B naming A as the business: not authorised there (tenant_forbidden, same as an unknown business).
          const wrongTenant = await receive(who.ownerB.token, rr, [{ received: 1 }], undefined, t.a.tenant.id)
          expect(wrongTenant.data.error.code).toBe("tenant_forbidden")
          // A's owner naming B as the business with A's return: not found.
          const viaOther = await receive(who.ownerA.token, rr, [{ received: 1 }], undefined, t.b.tenant.id)
          expect([403, 404]).toContain(viaOther.status)
          expect(await snap(rr)).toEqual(before)
        })

        it("a cancelled order is not returnable: refused, nothing changes", async () => {
          const rr = await requested("a", 1)
          await pg().raw(`update "order" set status = 'canceled', canceled_at = now() where id = ?`, [rr.orderId])
          const before = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 1 }])
          expect([r.status, r.data.error.details.reason]).toEqual([409, "order_not_returnable"])
          expect(await snap(rr)).toEqual(before)
        })
      })

      describe("quantities, replay and duplicates", () => {
        it("dry_run previews the plan and changes nothing", async () => {
          const rr = await requested("a", 2)
          const before = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 2 }], undefined, undefined, { dry_run: true })
          expect([r.status, r.data.status]).toEqual([200, "dry_run"])
          expect(r.data.data.preview.lines[0]).toMatchObject({ requested: 2, received_now: 2, damaged_now: 0 })
          expect(await snap(rr)).toEqual(before)
        })

        it("over-receipt is refused (409 over_receipt) and changes nothing; so is a line that is not part of the return", async () => {
          const rr = await requested("a", 2, 1) // 2 bought, 1 requested for return
          const before = await snap(rr)
          const over = await receive(who.ownerA.token, rr, [{ received: 1, damaged: 1 }])
          expect([over.status, over.data.error.details.reason]).toEqual([409, "over_receipt"])
          expect(over.data.error.details).toMatchObject({ requested: 1, already_received: 0, attempted: 2 })
          const alien = await receive(who.ownerA.token, rr, [{ received: 1, item: "ordli_not_in_this_return" }])
          expect(alien.status).toBe(404)
          expect(await snap(rr)).toEqual(before)
        })

        it("the same idempotency key replays the same result: no second stock movement, no second ledger entry", async () => {
          const rr = await requested("a", 1)
          const first = await receive(who.ownerSolo.token, rr, [{ received: 1 }], "rr-replay-key-1")
          expect(first.data.status).toBe("success")
          const mid = await snap(rr)
          const again = await receive(who.ownerSolo.token, rr, [{ received: 1 }], "rr-replay-key-1")
          expect([again.status, again.data.status]).toEqual([200, "replayed"])
          expect(again.data.data).toEqual(first.data.data)
          expect(await snap(rr)).toEqual(mid)
          // Same key, different quantities: idempotency conflict.
          const other = await receive(who.ownerSolo.token, rr, [{ damaged: 1 }], "rr-replay-key-1")
          expect([other.status, other.data.error.code]).toEqual([409, "idempotency_conflict"])
        })

        it("a SECOND, different receipt of lines that were fully received is refused (409 already_received): no second credit, no second stock movement", async () => {
          const rr = await requested("a", 1)
          expect((await receive(who.ownerA.token, rr, [{ received: 1 }])).status).toBe(200)
          const mid = await snap(rr)
          const outboxBefore = (await outbox(rr)).length
          await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
          const credits = (await outbox(rr)).filter((x) => x.type === "order.returned").length
          const second = await receive(who.mgrYes.token, rr, [{ received: 1 }])
          expect([second.status, second.data.error.details.reason]).toEqual([409, "already_received"])
          expect(await snap(rr)).toEqual(mid)
          await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
          expect((await outbox(rr)).filter((x) => x.type === "order.returned").length).toBe(credits)
          expect(credits).toBe(1)
          void outboxBefore
        })

        it("a short or partial receipt is refused (Medusa's confirm is not cumulative): nothing moves; received plus damaged equal to the request completes it, damaged units are not restocked", async () => {
          const rr = await requested("a", 2)
          const s0 = await snap(rr)
          const short = await receive(who.ownerA.token, rr, [{ received: 1 }])
          expect([short.status, short.data.error.details.reason]).toEqual([409, "partial_receipt_unsupported"])
          expect(short.data.error.details).toMatchObject({ requested: 2, attempted: 1 })
          expect(await snap(rr)).toEqual(s0)
          const mixed = await receive(who.ownerA.token, rr, [{ received: 1, damaged: 1 }])
          expect([mixed.status, mixed.data.error]).toEqual([200, undefined])
          const s2 = await snap(rr)
          expect(s2).toMatchObject({ stock: s0.stock + 1, status: "received", received: 2, damaged: 1, open_changes: 0 }) // the damaged unit is received but not restocked
          expect(s2.received_at).not.toBeNull()
          const ev = await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
          expect(ev.status).not.toBe("skipped")
          const credit = (await outbox(rr)).filter((x) => x.type === "order.returned")
          expect(credit).toHaveLength(1)
          expect(JSON.stringify(credit[0].payload.lines)).toContain("2") // the credit covers both returned units
        })

        it("a return Medusa already marks partially received (a platform administrator's partial round) is not built on", async () => {
          const rr = await requested("a", 2)
          await pg().raw(`update "return" set status = 'partially_received' where id = ?`, [rr.returnId])
          const s0 = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 2 }])
          expect([r.status, r.data.error.details.reason]).toEqual([409, "return_not_receivable"])
          expect(await snap(rr)).toEqual(s0)
        })

        it("a receipt half-built elsewhere (an open order change) is never adopted: 409 receipt_in_progress", async () => {
          const rr = await requested("a", 1)
          const { beginReceiveReturnWorkflow } = await import("@medusajs/medusa/core-flows")
          await beginReceiveReturnWorkflow(c()).run({ input: { return_id: rr.returnId, created_by: "user_platform" } as any })
          const before = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 1 }])
          expect([r.status, r.data.error.details.reason]).toEqual([409, "receipt_in_progress"])
          expect(await snap(rr)).toEqual(before)
        })

        it("a receipt whose Medusa step fails leaves no half-built change behind", async () => {
          const rr = await requested("a", 1)
          // Break the return's location so Medusa refuses the confirm after begin and receive-items ran.
          await pg().raw(`update "return" set location_id = 'sloc_nowhere' where id = ?`, [rr.returnId])
          const before = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 1 }])
          expect([409, 500, 400]).toContain(r.status)
          expect((await snap(rr)).open_changes).toBe(0)
          expect({ ...(await snap(rr)) }).toMatchObject({ stock: before.stock, received: 0 })
        })
      })

      describe("concurrency under the canonical per-order credit lock", () => {
        it("four staff confirm the same receipt at once (different keys): exactly one effect, the others already_received", async () => {
          for (let k = 0; k < 3; k++) {
            const rr = await requested("a", 1)
            const s0 = await snap(rr)
            const res = await within(60000, Promise.all([who.ownerA, who.mgrYes, who.opYes, who.ownerA].map((w) => settle(() => receive(w.token, rr, [{ received: 1 }])))))
            const outcome = res.map((r) => `${r.status}:${r.data?.error?.details?.reason ?? r.data?.error?.message ?? "ok"}`)
            const ok = res.filter((r) => r.status === 200)
            const refused = res.filter((r) => r.status !== 200)
            expect([...outcome].sort()).toEqual(["200:ok", "409:already_received", "409:already_received", "409:already_received"])
            expect(await audits("success").then((a) => a.filter((x) => x.request_id === ok[0].data.meta.request_id))).toHaveLength(1)
            for (const r of refused) expect([r.status, r.data.error.details.reason]).toEqual([409, "already_received"])
            const s = await snap(rr)
            expect(s).toMatchObject({ stock: s0.stock + 1, status: "received", received: 1, open_changes: 0 })
            expect(s.ledger).toHaveLength(1)
            await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
            expect((await outbox(rr)).filter((x) => x.type === "order.returned")).toHaveLength(1)
          }
        })

        it("the same request sent at once with ONE key: one effect; a late duplicate gets the stored result (the pipeline's own record write may collide for the loser, never a second effect)", async () => {
          const rr = await requested("a", 1)
          const s0 = await snap(rr)
          const res = await Promise.all([1, 2, 3].map(() => settle(() => receive(who.ownerSolo.token, rr, [{ received: 1 }], "rr-same-key-concurrent"))))
          expect(res.some((r) => r.status === 200)).toBe(true)
          for (const r of res) if (r.status !== 200) expect(String(r.data.error.message)).toMatch(/idempotency record .* already exists/)
          expect(await snap(rr)).toMatchObject({ stock: s0.stock + 1, received: 1 })
          expect((await snap(rr)).ledger).toHaveLength(1)
          const later = await receive(who.ownerSolo.token, rr, [{ received: 1 }], "rr-same-key-concurrent")
          expect([later.status, later.data.status]).toEqual([200, "replayed"])
          expect((await snap(rr)).ledger).toHaveLength(1)
        })

        it("the stock order.return_received subscriber (no direct emitter call) stores exactly one credit note event for the receipt, with the deterministic id", async () => {
          const rr = await requested("a", 2)
          const prev = process.env.SEDRA_DISABLE_ERP_SYNC
          process.env.SEDRA_DISABLE_ERP_SYNC = ""
          try {
            const r = await receive(who.ownerA.token, rr, [{ received: 2 }])
            expect([r.status, r.data.error]).toEqual([200, undefined])
            let rows: any[] = []
            for (let i = 0; i < 40 && !rows.length; i++) { rows = (await outbox(rr)).filter((x) => x.type === "order.returned"); if (!rows.length) await new Promise((res) => setTimeout(res, 250)) }
            await new Promise((res) => setTimeout(res, 1500)) // a second, duplicate row would appear by now
            rows = (await outbox(rr)).filter((x) => x.type === "order.returned")
            expect(rows.map((x) => x.event_id)).toEqual([returnedEventId(rr.returnId)])
          } finally {
            if (prev === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
            else process.env.SEDRA_DISABLE_ERP_SYNC = prev
          }
        })

        it("the receipt waits for the order's credit lock (the lock key is sedra:order-credit:<tenant>:<order>) and does not run while another holder has it", async () => {
          const rr = await requested("a", 1)
          expect(orderCreditKey(t.a.tenant.id, rr.orderId)).toBe(`sedra:order-credit:${t.a.tenant.id}:${rr.orderId}`)
          let release!: () => void
          const held = new Promise<void>((r) => { release = r })
          let entered!: () => void
          const inside = new Promise<void>((r) => { entered = r })
          const holder = withOrderCreditLock(c(), t.a.tenant.id, rr.orderId, async () => { entered(); await held })
          await inside
          const s0 = await snap(rr)
          // While another holder (a refund, an amendment) has the order, the receipt does not run: the bounded wait ends in the retryable 409.
          const blocked = await receive(who.ownerA.token, rr, [{ received: 1 }])
          expect([blocked.status, blocked.data.error.details.reason]).toEqual([409, "refund_in_progress"])
          expect(await snap(rr)).toEqual(s0)
          release()
          await holder
          const after = await settle(() => receive(who.ownerA.token, rr, [{ received: 1 }]))
          expect(after.status).toBe(200)
        })

        it("a receipt racing a standalone refund of the same order never credits the invoice twice", async () => {
          for (let k = 0; k < 3; k++) {
            const rr = await requested("a", 2)
            await payAndRefundAll(rr.orderId, `race${k}`)
            const res = await Promise.allSettled([
              settle(() => receive(who.ownerA.token, rr, [{ received: 2 }])),
              (async () => { for (let i = 0; ; i++) { try { return await emitPaymentRefunded(c(), `pay_race${k}`, null, ON) } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 8) continue; throw e } } })(),
            ])
            for (const r of res) expect(r.status).toBe("fulfilled")
            await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)
            await emitPaymentRefunded(c(), `pay_race${k}`, null, ON)
            const rows = (await outbox(rr)).filter((x) => !["failed_permanent", "skipped"].includes(x.status))
            const standalone = rows.filter((x) => x.type === "payment.refunded" && x.payload?.invoice_ref).reduce((s, x) => s + Math.round(Number(x.payload.amount) * 1000), 0)
            const returned = rows.filter((x) => x.type === "order.returned").length
            // The invoice is 22.000: a standalone refund of all of it and a credit note for both returned units can never both stand.
            expect(standalone > 0 && returned > 0).toBe(false)
            expect(standalone).toBeLessThanOrEqual(22000)
            expect((await snap(rr)).status).toBe("received") // the goods were received either way
          }
        })

        it("a receipt that would push the credits over the invoice is held, never sent: the credit note is not created, stock and receipt stand", async () => {
          const rr = await requested("a", 2)
          await payAndRefundAll(rr.orderId, "over")
          const refunded = await emitPaymentRefunded(c(), "pay_over", null, ON)
          expect(refunded.map((x: any) => x.status)).toEqual(["created"]) // 22.000 credited as a standalone refund (the whole invoice)
          const s0 = await snap(rr)
          const r = await receive(who.ownerA.token, rr, [{ received: 2 }])
          expect(r.status).toBe(200)
          expect((await snap(rr)).stock).toBe(s0.stock + 2)
          expect(await emitOrderReturned(c(), rr.orderId, rr.returnId, null, ON)).toEqual({ status: "skipped", reason: "credit_exceeds_invoice" })
          expect((await outbox(rr)).filter((x) => x.type === "order.returned" && !["failed_permanent", "skipped"].includes(x.status))).toHaveLength(0)
        })
      })

      /** A captured payment of the whole invoice (22.000) and a refund row of all of it. */
      const payAndRefundAll = async (orderId: string, tag: string) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 22 }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: "22", precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', 22, ?::jsonb, 'pp_offline_sedra', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${tag}`, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, 22, ?::jsonb, 'bhd', 'pp_offline_sedra', '{}'::jsonb, ?, ?, now(), now(), now())`, [`pay_${tag}`, raw, pc.id, `payses_${tag}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, 22, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${tag}`, raw, `pay_${tag}`])
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, 22, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [`refu_${tag}`, raw, `pay_${tag}`])
      }
    })
  },
})
