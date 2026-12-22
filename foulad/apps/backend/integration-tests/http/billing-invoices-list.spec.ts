import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BILLING_MODULE } from "../../src/modules/billing"
import { ensureAccount } from "../../src/lib/foulad/billing"

jest.setTimeout(240 * 1000)

/**
 * GET billing/invoices on real PostgreSQL: the paged Sedra subscription invoice history. Tenant A cannot list tenant
 * B's invoices (by path, by a guessed id or by a status filter), drafts are never listed, paging covers every row once,
 * and the Sedra and Foulad paths behave identically. Read only; no gateway is contacted.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("billing invoice history", () => {
      const ctx: Record<string, any> = {}
      const H = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true })
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      const mk = async (tenant: any, n: number, status: string, tag: string) => {
        const a = await ensureAccount(getContainer(), tenant.id)
        const svc: any = getContainer().resolve(BILLING_MODULE)
        const row = await svc.createBillingInvoices({
          tenant_id: tenant.id, account_id: a.id, number: `${tag}-${n}`, period: `p${String(n).padStart(2, "0")}-${tag}`, status, mode: "sandbox",
          currency_code: "bhd", lines: [{ description: "Plan", amount: "15.000" }], subtotal: "15.000", tax: "0.000", total: "15.000",
        })
        // Distinct creation times so newest-first is deterministic.
        await (getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw("update foulad_billing_invoice set created_at = ? where id = ?", [new Date(Date.UTC(2026, 0, 1) + n * 86_400_000), row.id])
        return row.id as string
      }

      beforeAll(async () => {
        const c = getContainer()
        const s = Date.now()
        ctx.a = (await provisionTenant(c, { handle: `bila${s}`, name: "Bil A" })).tenant
        ctx.b = (await provisionTenant(c, { handle: `bilb${s}`, name: "Bil B" })).tenant
        const tenants: any = c.resolve(TENANT_MODULE)
        const ownerA = await user(`bil-a-${s}@sedra.test`)
        const viewerA = await user(`bil-av-${s}@sedra.test`)
        const ownerB = await user(`bil-b-${s}@sedra.test`)
        await tenants.createTenantMembers([
          { tenant_id: ctx.a.id, actor_type: "user", actor_id: ownerA, role: "owner" },
          { tenant_id: ctx.a.id, actor_type: "user", actor_id: viewerA, role: "viewer" },
          { tenant_id: ctx.b.id, actor_type: "user", actor_id: ownerB, role: "owner" },
        ])
        ctx.tokA = (await issueSession(c, ownerA, "email")).access_token
        ctx.tokViewerA = (await issueSession(c, viewerA, "email")).access_token
        ctx.tokB = (await issueSession(c, ownerB, "email")).access_token
        ctx.idsA = []
        for (let n = 1; n <= 14; n++) ctx.idsA.push(await mk(ctx.a, n, n === 3 ? "open" : n === 5 ? "void" : "paid", "A"))
        ctx.draftA = await mk(ctx.a, 15, "draft", "A")
        ctx.idsB = []
        for (let n = 1; n <= 3; n++) ctx.idsB.push(await mk(ctx.b, n, "paid", "B"))
      })

      const path = (t: any, q = "", base = "sedra") => `/${base}/app/businesses/${t.id}/billing/invoices${q}`

      it("lists this business's invoices only, newest first, never drafts, exact decimal strings", async () => {
        const r = await api.get(path(ctx.a, "?limit=100"), H(ctx.tokA))
        expect(r.status).toBe(200)
        expect(r.data.count).toBe(14)
        expect(r.data.invoices.map((i: any) => i.id)).toEqual([...ctx.idsA].reverse())
        expect(r.data.invoices.map((i: any) => i.id)).not.toContain(ctx.draftA)
        for (const i of r.data.invoices) {
          expect(i.total).toBe("15.000")
          expect(i).not.toHaveProperty("payment_reference")
          expect(i).not.toHaveProperty("provider_charge_id")
        }
        expect(r.data.next_cursor).toBeNull()
      })

      it("tenant A cannot list tenant B's invoices: forbidden by path, and B's ids never appear in A's list", async () => {
        const cross = await api.get(path(ctx.b), H(ctx.tokA))
        expect(cross.status).toBe(403)
        expect(JSON.stringify(cross.data)).not.toContain(ctx.idsB[0])
        const reverse = await api.get(path(ctx.a), H(ctx.tokB))
        expect(reverse.status).toBe(403)
        const mine = await api.get(path(ctx.b), H(ctx.tokB))
        expect(mine.status).toBe(200)
        expect(mine.data.count).toBe(3)
        expect(mine.data.invoices.map((i: any) => i.id).sort()).toEqual([...ctx.idsB].sort())
        const all = await api.get(path(ctx.a, "?limit=100"), H(ctx.tokA))
        for (const id of ctx.idsB) expect(all.data.invoices.map((i: any) => i.id)).not.toContain(id)
        // A guessed foreign id as a status or cursor value reveals nothing.
        const probe = await api.get(path(ctx.a, `?status=${ctx.idsB[0]}`), H(ctx.tokA))
        expect(probe.status).toBe(400)
      })

      it("pages: 14 invoices at limit 5 are three pages, each row exactly once, opaque cursor, count stable", async () => {
        const seen: string[] = []
        let cursor: string | null = null
        let pages = 0
        do {
          const r: any = await api.get(path(ctx.a, `?limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`), H(ctx.tokA))
          expect(r.status).toBe(200)
          expect(r.data.count).toBe(14)
          expect(r.data.limit).toBe(5)
          seen.push(...r.data.invoices.map((i: any) => i.id))
          cursor = r.data.next_cursor
          pages++
        } while (cursor)
        expect(pages).toBe(3)
        expect(seen).toEqual([...ctx.idsA].reverse())
        const bad = await api.get(path(ctx.a, `?cursor=${Buffer.from("abc").toString("base64url")}`), H(ctx.tokA))
        expect(bad.status).toBe(400)
      })

      it("filters by status; draft and unknown statuses are refused", async () => {
        const open = await api.get(path(ctx.a, "?status=open"), H(ctx.tokA))
        expect(open.data.invoices.map((i: any) => i.id)).toEqual([ctx.idsA[2]])
        const voided = await api.get(path(ctx.a, "?status=void"), H(ctx.tokA))
        expect(voided.data.invoices.map((i: any) => i.id)).toEqual([ctx.idsA[4]])
        expect((await api.get(path(ctx.a, "?status=draft"), H(ctx.tokA))).status).toBe(400)
      })

      it("managers only: a viewer and an anonymous caller are refused; the Foulad alias matches; the overview keeps its 12", async () => {
        expect((await api.get(path(ctx.a), H(ctx.tokViewerA))).status).toBe(403)
        expect((await api.get(path(ctx.a), H())).status).toBe(401)
        const s = await api.get(path(ctx.a, "?limit=4"), H(ctx.tokA))
        const f = await api.get(path(ctx.a, "?limit=4", "foulad"), H(ctx.tokA))
        expect(f.status).toBe(200)
        expect(f.data).toEqual(s.data)
        const overview = await api.get(`/sedra/app/businesses/${ctx.a.id}/billing`, H(ctx.tokA))
        expect(overview.data.invoices).toHaveLength(12)
      })

      it("is read only: other methods are not served", async () => {
        for (const m of ["post", "put", "delete"] as const) {
          const r: any = m === "delete" ? await api.delete(path(ctx.a), H(ctx.tokA)) : await (api as any)[m](path(ctx.a), {}, H(ctx.tokA))
          expect([404, 405]).toContain(r.status)
        }
      })
    })
  },
})
