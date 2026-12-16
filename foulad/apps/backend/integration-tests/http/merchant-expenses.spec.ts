import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { writeTenantSettingKeys } from "../../src/lib/foulad/tenant-settings"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { decideApproval, invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { localDate } from "../../src/lib/foulad/expenses"
import { setVatRegistration, vatReconciliationOf } from "../../src/lib/foulad/vat"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

jest.setTimeout(240 * 1000)

/**
 * Merchant expenses on real Postgres: BHD precision (3 decimals, exact sums), edit history with revisions, soft delete,
 * summary by category and period, profit before tax in the sales report, AI proposals that run as the approving
 * person, idempotency, permissions and tenant isolation.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("merchant expenses (finance.expenses.*)", () => {
      let shop: any
      let other: any
      let aiToken: string
      const owner = () => ({ type: "user" as const, id: "user_it_exp_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      const viewer = () => ({ type: "user" as const, id: "user_it_exp_viewer", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "viewer" as const } })
      const otherOwner = () => ({ type: "user" as const, id: "user_it_exp_other", scopes: "*" as const, platformAdmin: false, memberships: { [other.tenant.id]: "owner" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any, opts: { key?: string; dry_run?: boolean; tenant?: string } = {}) =>
        invokeCapability(getContainer(), actor, { capability, tenant: opts.tenant ?? "exp-shop", input, idempotency_key: opts.key ?? `it-exp-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "app" }) as Promise<any>
      const today = () => localDate(new Date(), "Asia/Bahrain")

      beforeEach(async () => {
        const c = getContainer()
        shop = await provisionTenant(c, { handle: "exp-shop", name: "Expense Shop", currency_code: "bhd" } as any)
        other = await provisionTenant(c, { handle: "exp-other", name: "Other Shop", currency_code: "bhd" } as any)
        const svc: any = c.resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "exp-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: shop.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        aiToken = s.token
      })

      it("records, corrects with history, lists, summarises and soft-deletes with exact BHD amounts", async () => {
        const a = await run(owner(), "finance.expenses.create", { date: today(), amount: 0.105, category: "rent", payment_method: "bank_transfer", supplier: "Landlord", description: "November rent" })
        expect(a.ok).toBe(true)
        expect(a.data.expense).toMatchObject({ amount: "0.105", currency_code: "bhd", category: "rent", revision: 1, is_sedra_revenue: false })
        const b = await run(owner(), "finance.expenses.create", { date: today(), amount: 0.2, category: "utilities", payment_method: "cash" })
        await run(owner(), "finance.expenses.create", { date: today(), amount: 12.345, category: "rent", payment_method: "card" })

        // Precision: a 4th decimal is refused; another currency is refused.
        const bad = await run(owner(), "finance.expenses.create", { date: today(), amount: 1.0005, category: "rent", payment_method: "cash" })
        expect(bad.error).toMatchObject({ code: "invalid_input", details: { reason: "too_many_decimals" } })
        const usd = await run(owner(), "finance.expenses.create", { date: today(), amount: 1, currency_code: "usd", category: "rent", payment_method: "cash" })
        expect(usd.error.details.reason).toBe("currency_mismatch")
        const future = await run(owner(), "finance.expenses.create", { date: "2099-01-01", amount: 1, category: "rent", payment_method: "cash" })
        expect(future.error.details.reason).toBe("expense_date_in_future")

        // Exact sums (0.105 + 0.2 + 12.345 = 12.650, no float drift).
        const list = await run(owner(), "finance.expenses.list", { from_date: today(), to_date: today() })
        expect(list.data.count).toBe(3)
        expect(list.data.totals.by_currency).toEqual([{ currency_code: "bhd", count: 3, total: "12.650", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", cost_total: "12.650" }])
        const rentOnly = await run(owner(), "finance.expenses.list", { category: "rent", limit: 1 })
        expect(rentOnly.data.expenses).toHaveLength(1)
        expect(rentOnly.data.next_cursor).toBeTruthy()
        const page2 = await run(owner(), "finance.expenses.list", { category: "rent", limit: 1, cursor: rentOnly.data.next_cursor })
        expect(page2.data.expenses).toHaveLength(1)
        expect(page2.data.next_cursor).toBeNull()

        // Correction with history and revision check.
        const id = a.data.expense.id
        const upd = await run(owner(), "finance.expenses.update", { id, if_revision: 1, amount: 0.15, reason: "Typo" })
        expect(upd.data.expense).toMatchObject({ amount: "0.150", revision: 2 })
        const stale = await run(owner(), "finance.expenses.update", { id, if_revision: 1, amount: 0.16 })
        expect(stale.error).toMatchObject({ code: "conflict", details: { reason: "revision_conflict", current_revision: 2 } })
        const got = await run(owner(), "finance.expenses.get", { id })
        expect(got.data.history.map((h: any) => h.kind)).toEqual(["created", "updated"])
        expect(got.data.history[1]).toMatchObject({ revision: 2, changes: { amount: { from: "0.105", to: "0.150" } }, reason: "Typo", actor: "user:user_it_exp_owner" })

        // Summary by category and period.
        const sum = await run(owner(), "finance.expenses.summary", { period: "this_month", interval: "day" })
        expect(sum.data.summary.by_currency).toEqual([{ currency_code: "bhd", count: 3, total: "12.695", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", cost_total: "12.695" }])
        expect(sum.data.by_category.map((x: any) => [x.category, x.by_currency[0].total])).toEqual([["rent", "12.495"], ["utilities", "0.200"]])
        expect(sum.data.series).toEqual([{ bucket: today(), by_currency: [{ currency_code: "bhd", count: 3, total: "12.695", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", cost_total: "12.695" }] }])

        // Profit before tax in the sales report (no sales yet: net_before_tax is minus the expenses).
        const sales = await run(owner(), "finance.sales_report", { period: "this_month" })
        expect(sales.data.expenses.by_currency).toEqual([{ currency_code: "bhd", count: 3, expenses_total: "12.695", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", expenses_cost_total: "12.695", net_sales: "0.000", net_before_tax: "-12.695" }])
        expect(sales.data.definitions.net_before_tax).toBeTruthy()

        // Soft delete: gone from lists and totals, history kept.
        const del = await run(owner(), "finance.expenses.delete", { id: b.data.expense.id, reason: "Duplicate" })
        expect(del.data.expense.deleted).toMatchObject({ by: "user_it_exp_owner", reason: "Duplicate" })
        const after = await run(owner(), "finance.expenses.list", {})
        expect(after.data.totals.by_currency).toEqual([{ currency_code: "bhd", count: 2, total: "12.495", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", cost_total: "12.495" }])
        const kept = await run(owner(), "finance.expenses.get", { id: b.data.expense.id })
        expect(kept.data.history.map((h: any) => h.kind)).toEqual(["created", "deleted"])
        const again = await run(owner(), "finance.expenses.update", { id: b.data.expense.id, amount: 1 })
        expect(again.error.code).toBe("not_found")
      })

      it("input VAT (finance S0): refused for an unregistered business, validated, exact, historied, and read-only when owned by a source", async () => {
        const gross = { date: today(), amount: 11.55, category: "inventory_purchase", payment_method: "bank_transfer" }
        // Not VAT registered: VAT is refused, a plain expense still works and reads back with the additive fields empty.
        const no = await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 1.05 })
        expect(no.error).toMatchObject({ code: "invalid_input", details: { reason: "vat_not_registered" } })
        const plain = await run(owner(), "finance.expenses.create", { ...gross, amount: 5 })
        expect(plain.data.expense).toMatchObject({ amount: "5.000", vat_amount: null, net_amount: "5.000", supplier_vat_number: null, document_number: null, source: "manual" })

        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "123456789012345", effective_from: "2020-01-01" }, "user_it_exp_owner")

        const made = await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 1.05, supplier_vat_number: "1234 5678 9012 345", document_number: " SUP-77 " })
        expect(made.ok).toBe(true)
        expect(made.data.expense).toMatchObject({ amount: "11.550", vat_amount: "1.050", net_amount: "10.500", supplier_vat_number: "123456789012345", document_number: "SUP-77", source: "manual", revision: 1 })
        const id = made.data.expense.id

        // Validation: VAT must be less than the gross, at most 3 decimals, and the supplier VAT number must have 15 digits.
        expect((await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 11.55 })).error.details.reason).toBe("invalid_vat_amount")
        expect((await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 1.0005 })).error.details.reason).toBe("too_many_decimals")
        expect((await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 1, supplier_vat_number: "12345" })).error.details.reason).toBe("invalid_vat_number")

        // Exact reads: list totals keep meaning the gross; the row carries the split.
        const list = await run(owner(), "finance.expenses.list", { category: "inventory_purchase" })
        expect(list.data.totals.by_currency).toEqual([{ currency_code: "bhd", count: 2, total: "16.550", recoverable_vat_total: "1.050", non_recoverable_vat_total: "0.000", cost_total: "15.500" }])
        expect(list.data.expenses.find((e: any) => e.id === id)).toMatchObject({ vat_amount: "1.050", net_amount: "10.500" })

        // Correcting the amount cannot leave VAT >= amount; a valid correction is historied; null clears the VAT.
        expect((await run(owner(), "finance.expenses.update", { id, amount: 1 })).error.details.reason).toBe("invalid_vat_amount")
        const upd = await run(owner(), "finance.expenses.update", { id, if_revision: 1, amount: 22, vat_amount: 2, reason: "Bill correction" })
        expect(upd.data.expense).toMatchObject({ amount: "22.000", vat_amount: "2.000", net_amount: "20.000", revision: 2 })
        const cleared = await run(owner(), "finance.expenses.update", { id, vat_amount: null })
        expect(cleared.data.expense).toMatchObject({ vat_amount: null, net_amount: "22.000", revision: 3 })
        const got = await run(owner(), "finance.expenses.get", { id })
        expect(got.data.history.map((h: any) => h.kind)).toEqual(["created", "updated", "updated"])
        expect(got.data.history[1].changes).toMatchObject({ amount: { from: "11.550", to: "22.000" }, vat_amount: { from: "1.050", to: "2.000" } })
        expect(got.data.history[2].changes).toMatchObject({ vat_amount: { from: "2.000", to: null } })

        // Dry run previews the VAT without recording.
        const dry = await run(owner(), "finance.expenses.create", { ...gross, vat_amount: 1.05 }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect(JSON.stringify(dry.data)).toContain("1.050")

        // An expense owned by another record (a supplier bill in a later slice) refuses edits and deletes.
        await getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_expense set source = 'supplier_bill', source_id = 'bill_it_1' where id = ?`, [id])
        const u = await run(owner(), "finance.expenses.update", { id, description: "x" })
        expect(u.error).toMatchObject({ code: "conflict", details: { reason: "managed_by_source", source: "supplier_bill", source_id: "bill_it_1" } })
        const d = await run(owner(), "finance.expenses.delete", { id })
        expect(d.error).toMatchObject({ code: "conflict", details: { reason: "managed_by_source" } })
        expect((await run(owner(), "finance.expenses.get", { id })).data.expense).toMatchObject({ source: "supplier_bill", deleted: null })

        // Another business never sees it.
        expect((await run(otherOwner(), "finance.expenses.get", { id }, { tenant: "exp-other" })).error.code).toBe("not_found")
      })

      it("amount and vat_amount accept a decimal string as well as a number; extra decimals are refused, never rounded", async () => {
        // A separate actor: the pipeline limits writes per actor (30 a minute), and the other tests share the owner above.
        const strOwner = () => ({ ...owner(), id: "user_it_exp_string_owner" })
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "123456789012345", effective_from: "2020-01-01" }, "user_it_exp_owner")
        const base = { date: today(), category: "equipment", payment_method: "card" }
        const asString = await run(strOwner(), "finance.expenses.create", { ...base, amount: "11.550", vat_amount: "1.050" })
        const asNumber = await run(strOwner(), "finance.expenses.create", { ...base, amount: 11.55, vat_amount: 1.05 })
        for (const r of [asString, asNumber]) expect(r.data.expense).toMatchObject({ amount: "11.550", vat_amount: "1.050", net_amount: "10.500" })
        // Short strings are padded to the currency decimals; whitespace is trimmed.
        expect((await run(strOwner(), "finance.expenses.create", { ...base, amount: " 5.5 " })).data.expense.amount).toBe("5.500")

        // A 4th decimal is refused in every form (invalid_input / too_many_decimals), and nothing is recorded.
        for (const input of [{ amount: "1.0005" }, { amount: 1.0005 }, { amount: "10", vat_amount: "1.0005" }, { amount: "10", vat_amount: 1.0005 }]) {
          const bad = await run(strOwner(), "finance.expenses.create", { ...base, ...input })
          expect(bad.error).toMatchObject({ code: "invalid_input", details: { reason: "too_many_decimals" } })
        }
        for (const amount of ["abc", "1e3", "-1", "0"]) {
          expect((await run(strOwner(), "finance.expenses.create", { ...base, amount })).error.code).toBe("invalid_input")
        }
        expect((await run(strOwner(), "finance.expenses.list", {})).data.count).toBe(3)

        // Update takes strings too, with the same exactness and the VAT-below-amount rule.
        const id = asString.data.expense.id
        const upd = await run(strOwner(), "finance.expenses.update", { id, amount: "22.000", vat_amount: "2.000" })
        expect(upd.data.expense).toMatchObject({ amount: "22.000", vat_amount: "2.000", net_amount: "20.000", revision: 2 })
        expect((await run(strOwner(), "finance.expenses.update", { id, amount: "22.0001" })).error.details.reason).toBe("too_many_decimals")
        expect((await run(strOwner(), "finance.expenses.update", { id, vat_amount: "22" })).error.details.reason).toBe("invalid_vat_amount")

        // The same through the app route (JSON body with strings), as Sedra Apple sends it.
        const c = getContainer()
        const issued = await issueSession(c, (await (async () => {
          const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "exp-string-owner@example.test" }] } as any })
          const uid = (result as any)[0].id as string
          await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: shop.tenant.id, actor_type: "user", actor_id: uid, role: "manager" }])
          return uid
        })()), "email")
        const H = { headers: { authorization: `Bearer ${issued.access_token}`, "idempotency-key": "it-exp-string-app-1" }, validateStatus: () => true }
        const viaApp = await api.post("/sedra/app/businesses/exp-shop/finance/expenses", { ...base, amount: "3.250", vat_amount: "0.250" }, H)
        expect(viaApp.status).toBe(200)
        expect(viaApp.data.expense).toMatchObject({ amount: "3.250", vat_amount: "0.250", net_amount: "3.000" })
        const tooMany = await api.post("/sedra/app/businesses/exp-shop/finance/expenses", { ...base, amount: "3.2501" }, { ...H, headers: { ...H.headers, "idempotency-key": "it-exp-string-app-2" } })
        expect(tooMany.status).toBe(400)
        expect(tooMany.data.error.details.reason).toBe("too_many_decimals")
      })

      it("VAT by expense date, recoverable vs non-recoverable VAT in profit, and VAT-only changes in the approval preview", async () => {
        // A separate person: the write rate limit is per actor and shared by this whole file.
        const vatOwner = () => ({ ...owner(), id: "user_it_exp_vat_owner" })
        const base = { amount: "11.550", category: "inventory_purchase", payment_method: "bank_transfer" }
        const reg: any = await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "123456789012345", effective_from: "2026-10-01" }, "user_it_exp_owner")
        expect(reg.window).toEqual({ effective_from: "2026-10-01", effective_to: null })
        // Dated before the registration took effect: refused with a clear reason; on the effective date: recorded.
        const early: any = await run(vatOwner(), "finance.expenses.create", { ...base, date: "2026-09-30", vat_amount: "1.050" })
        expect(early.error).toMatchObject({ code: "invalid_input", details: { reason: "vat_not_registered_on_date", expense_date: "2026-09-30", effective_from: "2026-10-01" } })
        const rec: any = await run(vatOwner(), "finance.expenses.create", { ...base, date: today(), vat_amount: "1.050" })
        expect(rec.data.expense).toMatchObject({ vat_amount: "1.050", vat_recoverable: true, vat_treatment: "recoverable_input_vat", net_amount: "10.500", cost_amount: "10.500" })
        const non: any = await run(vatOwner(), "finance.expenses.create", { ...base, amount: "5.000", date: today(), vat_amount: "0.500", vat_recoverable: false })
        expect(non.data.expense).toMatchObject({ vat_recoverable: false, vat_treatment: "non_recoverable_vat", net_amount: "4.500", cost_amount: "5.000" })

        // Profit: recoverable VAT is not a cost; non-recoverable VAT is. Gross 11.550 + 5.000 = 16.550. (The unit tests cover the other refusals; this file shares one write rate limit.)
        const sales: any = await run(vatOwner(), "finance.sales_report", { from: "2026-09-01T00:00:00+03:00", to: new Date(Date.now() + 86400000).toISOString() })
        expect(sales.data.expenses.by_currency[0]).toMatchObject({ expenses_total: "16.550", recoverable_vat_total: "1.050", non_recoverable_vat_total: "0.500", expenses_cost_total: "15.500", net_before_tax: "-15.500" })

        // A VAT-only change is visible in the approval preview (dry run), before and after.
        const dry: any = await run(vatOwner(), "finance.expenses.update", { id: rec.data.expense.id, vat_amount: "1.200" }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        const pv: any = (dry.data?.preview ?? dry.preview ?? dry.data)
        expect(pv.changes).toEqual({ vat_amount: { from: "1.050", to: "1.200" } })
        expect(pv.before).toMatchObject({ vat_amount: "1.050", cost_amount: "10.500" })
        expect(pv.after).toMatchObject({ vat_amount: "1.200", cost_amount: "10.350" })
      })

      it("a registration without its real effective date is never assumed; existing VAT expenses outside the registration are flagged, not changed", async () => {
        const c = getContainer()
        const legacyOwner = () => ({ ...owner(), id: "user_it_exp_legacy_owner" })
        const tenantNow = async () => (c.resolve(TENANT_MODULE) as any).retrieveTenant(shop.tenant.id)
        await setVatRegistration(c, shop.tenant.id, { registered: true, number: "123456789012345", effective_from: "2026-10-01" }, "user_it_exp_owner")
        const kept: any = await run(legacyOwner(), "finance.expenses.create", { amount: "11.550", category: "rent", payment_method: "cash", date: today(), vat_amount: "1.050" })
        expect(kept.ok).toBe(true)
        // Registered without a date (as before the field existed): no date is assumed, VAT on expenses waits for it.
        await setVatRegistration(c, shop.tenant.id, { registered: true, number: "123456789012345" }, "user_it_exp_owner")
        const refused: any = await run(legacyOwner(), "finance.expenses.create", { amount: "2.100", category: "rent", payment_method: "cash", date: today(), vat_amount: "0.100" })
        expect(refused.error).toMatchObject({ code: "invalid_input", details: { reason: "vat_effective_from_required" } })
        expect(await vatReconciliationOf(c, await tenantNow())).toEqual({ needs_effective_from: true, expenses_to_review: 1 })
        // The real date is later than an existing VAT expense: that expense is flagged for review and left as it was.
        const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
        await setVatRegistration(c, shop.tenant.id, { registered: true, number: "123456789012345", effective_from: tomorrow }, "user_it_exp_owner")
        expect(await vatReconciliationOf(c, await tenantNow())).toEqual({ needs_effective_from: false, expenses_to_review: 1 })
        const again: any = await run(legacyOwner(), "finance.expenses.get", { id: kept.data.expense.id })
        expect(again.data.expense).toMatchObject({ vat_amount: "1.050", amount: "11.550" })
      })

      it("replays the same idempotency key instead of recording twice", async () => {
        const input = { date: today(), amount: 3.5, category: "fees", payment_method: "card" }
        const first = await run(owner(), "finance.expenses.create", input, { key: "it-exp-same-key-1" })
        const second = await run(owner(), "finance.expenses.create", input, { key: "it-exp-same-key-1" })
        expect(second.status).toBe("replayed")
        expect(second.data.expense.id).toBe(first.data.expense.id)
        const list = await run(owner(), "finance.expenses.list", {})
        expect(list.data.count).toBe(1)
        const dry = await run(owner(), "finance.expenses.create", { ...input, amount: 1.25 }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect((await run(owner(), "finance.expenses.list", {})).data.count).toBe(1)
      })

      it("an AI assistant only proposes; the approver records it under their own name", async () => {
        const ai = (cap: string, body: any) => api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
        const p = await ai("finance.expenses.create", { tenant: "exp-shop", idempotency_key: "it-exp-ai-1", input: { date: today(), amount: 7.125, category: "marketing", payment_method: "card" } })
        expect(p.status).toBe(202)
        expect(p.data.status).toBe("pending_approval")
        expect((await run(owner(), "finance.expenses.list", {})).data.count).toBe(0)
        // The assistant can read expenses freely.
        const read = await ai("finance.expenses.list", { tenant: "exp-shop", input: {} })
        expect(read.status).toBe(200)
        const decided: any = await decideApproval(getContainer(), owner(), p.data.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const list = await run(owner(), "finance.expenses.list", {})
        expect(list.data.expenses[0]).toMatchObject({ amount: "7.125", created_by: { id: "user_it_exp_owner" } })
        const got = await run(owner(), "finance.expenses.get", { id: list.data.expenses[0].id })
        expect(got.data.history[0]).toMatchObject({ kind: "created", approval_id: p.data.approval_id })
      })

      it("viewers cannot record or read expenses; other businesses never see them", async () => {
        const mine = await run(owner(), "finance.expenses.create", { date: today(), amount: 2, category: "salaries", payment_method: "bank_transfer" })
        const w = await run(viewer(), "finance.expenses.create", { date: today(), amount: 2, category: "rent", payment_method: "cash" })
        expect(w.error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission", permission: "expenses.record" } })
        const r = await run(viewer(), "finance.expenses.list", {})
        expect(r.error.code).toBe("tenant_forbidden")
        // Viewers still get the sales report, without expense figures.
        const sales = await run(viewer(), "finance.sales_report", { period: "this_month" })
        expect(sales.ok).toBe(true)
        expect(sales.data.expenses).toBeUndefined()
        // Another business: its own id space only (not_found, never "exists elsewhere").
        const x = await run(otherOwner(), "finance.expenses.get", { id: mine.data.expense.id }, { tenant: "exp-other" })
        expect(x.error.code).toBe("not_found")
        const y = await run(otherOwner(), "finance.expenses.delete", { id: mine.data.expense.id }, { tenant: "exp-other" })
        expect(y.error.code).toBe("not_found")
        expect((await run(otherOwner(), "finance.expenses.list", {}, { tenant: "exp-other" })).data.count).toBe(0)
        const z = await run(otherOwner(), "finance.expenses.list", {}, { tenant: "exp-shop" })
        expect(z.error.code).toBe("tenant_forbidden")
      })
      it("app API: vendor seats never see the business's expenses; permission-only writers get { id, revision }; receipts", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        const user = async (email: string) => {
          const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })
          return (result as any)[0].id as string
        }
        const mgr = await user("exp-manager@example.test")
        const vnd = await user("exp-vendor@example.test")
        const op = await user("exp-operator@example.test")
        await tenants.createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: vnd, role: "manager", vendor_id: "vnd_it_exp_1" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: op, role: "operator" },
        ])
        await writeTenantSettingKeys(c, shop.tenant.id, { permission_overrides: { "expenses.record": { [op]: true } } })
        const tok = { mgr: (await issueSession(c, mgr, "email")).access_token, vnd: (await issueSession(c, vnd, "email")).access_token, op: (await issueSession(c, op, "email")).access_token }
        const base = "/sedra/app/businesses/exp-shop"
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]).toString("base64")

        // The business's expense, recorded by a manager through the app (full view back).
        const made = await api.post(`${base}/finance/expenses`, { date: today(), amount: 250.5, category: "salaries", payment_method: "bank_transfer", attachment: { data_base64: png, filename: "slip.png" } }, H(tok.mgr, { "idempotency-key": "it-exp-app-mgr-1" }))
        expect(made.status).toBe(200)
        expect(made.data.expense).toMatchObject({ amount: "250.500", category: "salaries", has_attachment: true })

        // Manager: the sales report carries the expense figures.
        const mgrSales = await api.get(`${base}/reports/sales`, H(tok.mgr))
        expect(mgrSales.status).toBe(200)
        expect(mgrSales.data.expenses.by_currency[0]).toMatchObject({ currency_code: "bhd", expenses_total: "250.500" })

        // Manager vendor seat: the business-wide sales report is not available to it at all (D13), so no expenses block,
        // no expenses_total and no net_before_tax can reach it.
        const vSales = await api.get(`${base}/reports/sales`, H(tok.vnd))
        expect(vSales.status).toBe(403)
        expect(JSON.stringify(vSales.data)).not.toMatch(/expenses|expenses_total|net_before_tax/)
        // ...and its own expense list does not include the business's expenses.
        const vList = await api.get(`${base}/finance/expenses`, H(tok.vnd))
        expect(vList.status).toBe(200)
        expect(vList.data.count).toBe(0)

        // Operator holding only the permission: writes work, responses carry { id, revision } only; reads are refused.
        const opMade = await api.post(`${base}/finance/expenses`, { date: today(), amount: 1.25, category: "utilities", payment_method: "cash" }, H(tok.op, { "idempotency-key": "it-exp-app-op-1" }))
        expect(opMade.status).toBe(200)
        expect(Object.keys(opMade.data.expense).sort()).toEqual(["id", "revision"])
        const opUpd = await api.patch(`${base}/finance/expenses/${opMade.data.expense.id}`, { amount: 1.5, if_revision: 1 }, H(tok.op, { "idempotency-key": "it-exp-app-op-2" }))
        expect(opUpd.status).toBe(200)
        expect(opUpd.data.expense).toEqual({ id: opMade.data.expense.id, revision: 2 })
        const opDel = await api.delete(`${base}/finance/expenses/${opMade.data.expense.id}`, H(tok.op, { "idempotency-key": "it-exp-app-op-3" }))
        expect(opDel.status).toBe(200)
        expect(opDel.data.expense).toEqual({ id: opMade.data.expense.id, revision: 2 })
        expect(opDel.data.deleted).toBe(true)
        expect((await api.get(`${base}/finance/expenses`, H(tok.op))).status).toBe(403)

        // Receipt: managers download it through the app route; the operator and the vendor seat cannot.
        const rec = await api.get(`${base}/finance/expenses/${made.data.expense.id}/attachment`, { ...H(tok.mgr), responseType: "arraybuffer" })
        expect(rec.status).toBe(200)
        expect(rec.headers["content-type"]).toMatch(/image\/png/)
        expect(rec.headers["cache-control"]).toBe("private, no-store")
        expect(Buffer.from(rec.data).toString("base64")).toBe(png)
        expect((await api.get(`${base}/finance/expenses/${made.data.expense.id}/attachment`, H(tok.op))).status).toBe(403)
        expect((await api.get(`${base}/finance/expenses/${made.data.expense.id}/attachment`, H(tok.vnd))).status).toBe(404)
      })
    })
  },
})
