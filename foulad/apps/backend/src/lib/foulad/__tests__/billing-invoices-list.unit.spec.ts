import { BILLING_MODULE } from "../../../modules/billing"
import { listBusinessInvoices } from "../billing"

/**
 * GET billing/invoices: the paged invoice history. The fake service honours the filter, skip, take and order like
 * the real one, so a wrong tenant filter, a leaked draft or a bad page shows up here.
 */
const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000)
function fake(rows: any[]) {
  const calls: any[] = []
  const svc = {
    listAndCountBillingInvoices: async (f: any, o: any) => {
      calls.push({ f, o })
      let r = rows.filter((x) => x.tenant_id === f.tenant_id)
      r = f.status?.$ne ? r.filter((x) => x.status !== f.status.$ne) : r.filter((x) => x.status === f.status)
      r = [...r].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
      return [r.slice(o.skip, o.skip + o.take), r.length]
    },
  }
  return { container: { resolve: (k: string) => (k === BILLING_MODULE ? svc : null) }, calls }
}
const inv = (n: number, tenant: string, status = "paid") => ({
  id: `binv_${String(n).padStart(3, "0")}`, tenant_id: tenant, number: `SED-${n}`, period: "2026-01", status, mode: "sandbox", currency_code: "bhd",
  lines: [{ description: "Plan", amount: "15.000" }], subtotal: "15.000", tax: "0.000", total: "15.000", created_at: at(n),
  payment_reference: "chg_secret", provider_charge_id: "chg_secret", attempts: 3,
})

describe("listBusinessInvoices", () => {
  const rows = [...Array.from({ length: 7 }, (_, i) => inv(i + 1, "ten_a")), inv(8, "ten_a", "draft"), inv(9, "ten_a", "open"), inv(10, "ten_b"), inv(11, "ten_b", "open")]

  it("lists only this business, newest first, never drafts, with exact decimal strings", async () => {
    const { container } = fake(rows)
    const r = await listBusinessInvoices(container, "ten_a", {})
    expect(r.count).toBe(8)
    expect(r.invoices.map((i: any) => i.id)).toEqual(["binv_009", "binv_007", "binv_006", "binv_005", "binv_004", "binv_003", "binv_002", "binv_001"])
    expect(r.invoices.every((i: any) => i.total === "15.000" && typeof i.subtotal === "string")).toBe(true)
    expect(r.next_cursor).toBeNull()
  })

  it("filters the tenant and the draft exclusion in the query itself", async () => {
    const { container, calls } = fake(rows)
    await listBusinessInvoices(container, "ten_b", {})
    expect(calls[0].f).toEqual({ tenant_id: "ten_b", status: { $ne: "draft" } })
  })

  it("pages with an opaque cursor and covers every row exactly once", async () => {
    const { container } = fake(rows)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await listBusinessInvoices(container, "ten_a", { limit: "3", cursor })
      seen.push(...r.invoices.map((i: any) => i.id))
      cursor = r.next_cursor ?? undefined
      pages++
      expect(r.limit).toBe(3)
    } while (cursor)
    expect(pages).toBe(3)
    expect(new Set(seen).size).toBe(8)
  })

  it("filters by status and refuses draft and unknown statuses", async () => {
    const { container } = fake(rows)
    const open = await listBusinessInvoices(container, "ten_a", { status: "open" })
    expect(open.invoices.map((i: any) => i.id)).toEqual(["binv_009"])
    await expect(listBusinessInvoices(container, "ten_a", { status: "draft" })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(listBusinessInvoices(container, "ten_a", { status: "x" })).rejects.toMatchObject({ code: "invalid_input" })
  })

  it("clamps the limit and refuses a bad cursor", async () => {
    const { container } = fake(rows)
    expect((await listBusinessInvoices(container, "ten_a", { limit: "100000" })).limit).toBe(100)
    expect((await listBusinessInvoices(container, "ten_a", { limit: "0" })).limit).toBe(50)
    await expect(listBusinessInvoices(container, "ten_a", { cursor: Buffer.from("abc").toString("base64url") })).rejects.toMatchObject({ code: "invalid_input" })
  })

  it("returns the overview's invoice view only: no payment reference, charge id or attempt counters", async () => {
    const { container } = fake(rows)
    const r = await listBusinessInvoices(container, "ten_a", { limit: "1" })
    const keys = Object.keys(r.invoices[0])
    for (const k of ["payment_reference", "provider_charge_id", "attempts", "tenant_id", "account_id"]) expect(keys).not.toContain(k)
    expect(JSON.stringify(r)).not.toContain("chg_secret")
  })
})

describe("billing/invoices route alias", () => {
  it("the Sedra alias serves the same handler", () => {
    const a = require("../../../api/foulad/app/businesses/[tenant]/billing/invoices/route")
    const b = require("../../../api/sedra/app/businesses/[tenant]/billing/invoices/route")
    expect(typeof a.GET).toBe("function")
    expect(b.GET).toBe(a.GET)
    expect(Object.keys(a)).toEqual(["GET"])
  })
})
