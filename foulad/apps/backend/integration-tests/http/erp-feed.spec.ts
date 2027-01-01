import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { ERP_MODULE } from "../../src/modules/erp"
import { erpBusinessId, ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { erpSyncStatus } from "../../src/lib/foulad/erp/outbox"
import { ERP_FEED_CAPABILITY, erpFeedStatus, pullErpFeed, pullErpFeeds, reconcileInbound } from "../../src/lib/foulad/erp/feed"
import type { FeedPage, ReconcileResult } from "../../src/lib/foulad/erp/client"
import { ERP_PROFILE, optInQaShop } from "../../src/migration-scripts/erp-e2e-qa-shop-ledger"
import { requestAutoProvisioning } from "../../src/lib/foulad/erp/provision"

jest.setTimeout(240 * 1000)

/**
 * ERP to Core feed (contract erp-core-v1, "ERP-to-Core event feed") at the persistence boundary: real Postgres and module,
 * a fake gateway page source. No live gateway is ever called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP to Core feed", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const t: Record<string, any> = {}
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const inbound = async (tenantId: string) => (await erp().listErpInboundEvents({ tenant_id: tenantId }, { take: 200, order: { event_id: "ASC" } }))
      const biz = async (tenantId: string) => (await erp().listErpBusinesses({ tenant_id: tenantId }, { take: 1 }))[0]

      const ev = (tenantId: string, n: number, extra: any = {}) => ({
        event_id: `erp:invoice:ACC-SINV-${n}:v1`, origin: "erp", business_id: erpBusinessId(tenantId), entity_type: "Sales Invoice", entity_id: `ACC-SINV-${n}`,
        entity_version: 1, type: "invoice.issued", correlation_id: null, causation_id: null, actor_id: "erp-user", timestamp: "2026-12-05T08:00:00Z",
        data: { document: `ACC-SINV-${n}`, total: 5.5, currency: "BHD" }, ...extra,
      })
      /** A fake feed: pages keyed by the cursor asked for (null = from the start); records each request. */
      const feed = (pages: Record<string, FeedPage>) => {
        const asked: { business: string; after: string | null }[] = []
        const fetchPage = async (_cfg: any, business: string, after: string | null): Promise<FeedPage> => {
          asked.push({ business, after })
          return pages[after ?? "START"] ?? { kind: "ok", events: [], next: null, has_more: false }
        }
        return { asked, fetchPage }
      }

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          // A business that is not a live merchant (demo data) has no ledger and is never eligible; a ledger that exists always is.
          if (flagged) {
            await ensureErpBusiness(c(), r.tenant.id)
            await setErpProvisioningState(c(), r.tenant.id, "ready")
          }
          return r.tenant
        }
        t.A = await mk("erp-feed-a", true)
        t.B = await mk("erp-feed-b", true)
        t.REAL = await mk("erp-feed-real", false)
      })

      it("is gated: flag off, gateway not configured, a business that is not a live merchant, a business not ready", async () => {
        const f = feed({})
        expect(await pullErpFeed(c(), t.A.id, { env: OFF, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ skipped: "disabled" })
        expect(await pullErpFeed(c(), t.A.id, { env: ON, config: null, fetchPage: f.fetchPage })).toMatchObject({ skipped: "not_configured" })
        expect(await pullErpFeed(c(), t.REAL.id, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ skipped: "not_live_business" })
        await setErpProvisioningState(c(), t.B.id, "suspended")
        expect(await pullErpFeed(c(), t.B.id, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ skipped: "not_ready" })
        expect(f.asked).toEqual([])
      })

      it("applies pages in order, stores the cursor with its page, and a replay adds nothing", async () => {
        const A = t.A.id
        const f = feed({
          START: { kind: "ok", events: [ev(A, 1), ev(A, 2)], next: "c1", has_more: true },
          c1: { kind: "ok", events: [ev(A, 3, { type: "credit_note.issued", event_id: "erp:credit_note:ACC-SINV-3:v1", entity_type: "Sales Invoice" })], next: "c2", has_more: false },
        })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ pages: 2, applied: 3, ignored_stale: 0, duplicate: 0 })
        expect(f.asked).toEqual([{ business: erpBusinessId(A), after: null }, { business: erpBusinessId(A), after: "c1" }])
        expect((await biz(A)).feed_cursor).toBe("c2")
        expect((await inbound(A)).map((r: any) => [r.event_id, r.status])).toEqual([
          ["erp:credit_note:ACC-SINV-3:v1", "applied"], ["erp:invoice:ACC-SINV-1:v1", "applied"], ["erp:invoice:ACC-SINV-2:v1", "applied"],
        ])
        // Replay from the start (an older cursor): the same ids come back and nothing is added.
        await erp().updateErpBusinesses({ id: (await biz(A)).id, feed_cursor: null })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ applied: 0, duplicate: 3 })
        expect(await inbound(A)).toHaveLength(3)
        // Business B never sees A's rows.
        expect(await inbound(t.B.id)).toEqual([])
        const status = await erpSyncStatus(c(), A, ON)
        expect(status.inbound).toMatchObject({ applied: 3, ignored_stale: 0, by_type: { "invoice.issued": 2, "credit_note.issued": 1 }, last_error_reason: null })
      })

      it("two businesses with the same ERP document name each keep their own document (ids are per site)", async () => {
        // Each business is its own ERPNext site with its own naming series: the same event id is a different document.
        const a = feed({ START: { kind: "ok", events: [ev(t.A.id, 1)], next: "a1", has_more: false } })
        const b = feed({ START: { kind: "ok", events: [ev(t.B.id, 1, { data: { document: "ACC-SINV-1", total: 9.25, currency: "BHD" } })], next: "b1", has_more: false } })
        expect(await pullErpFeed(c(), t.A.id, { env: ON, config: CFG, fetchPage: a.fetchPage })).toMatchObject({ applied: 1, duplicate: 0 })
        expect(await pullErpFeed(c(), t.B.id, { env: ON, config: CFG, fetchPage: b.fetchPage })).toMatchObject({ applied: 1, duplicate: 0 })
        const [ra] = await inbound(t.A.id)
        const [rb] = await inbound(t.B.id)
        expect([ra.event_id, rb.event_id]).toEqual(["erp:invoice:ACC-SINV-1:v1", "erp:invoice:ACC-SINV-1:v1"])
        expect([ra.data.total, rb.data.total]).toEqual([5.5, 9.25])
        expect([ra.erp_business_id, rb.erp_business_id]).toEqual([erpBusinessId(t.A.id), erpBusinessId(t.B.id)])
        // A replay in either business is still deduplicated within that business.
        expect(await pullErpFeed(c(), t.B.id, { env: ON, config: CFG, fetchPage: async () => ({ kind: "ok", events: [ev(t.B.id, 1)], next: "b2", has_more: false }) })).toMatchObject({ applied: 0, duplicate: 1 })
      })

      it("an entity version Core already holds is kept as ignored_stale, never applied", async () => {
        const A = t.A.id
        const v2 = ev(A, 7, { event_id: "erp:invoice:ACC-SINV-7:v2", entity_version: 2 })
        const v1 = ev(A, 7)
        const f = feed({ START: { kind: "ok", events: [v2, v1], next: "c1", has_more: false } })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ applied: 1, ignored_stale: 1 })
        expect((await inbound(A)).map((r: any) => [r.event_id, r.status])).toEqual([["erp:invoice:ACC-SINV-7:v1", "ignored_stale"], ["erp:invoice:ACC-SINV-7:v2", "applied"]])
      })

      it("fails closed: a foreign business id or a malformed event refuses the whole page and keeps the cursor", async () => {
        const A = t.A.id
        await erp().updateErpBusinesses({ id: (await biz(A)).id, feed_cursor: "c0" })
        const foreign = feed({ c0: { kind: "ok", events: [ev(A, 1), ev(t.B.id, 2)], next: "c1", has_more: false } })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: foreign.fetchPage })).toMatchObject({ refused: "feed_contract:business_id", applied: 0 })
        expect(await inbound(A)).toEqual([])
        expect(await biz(A)).toMatchObject({ feed_cursor: "c0", feed_error_reason: "feed_contract:business_id" })
        for (const [bad, field] of [[{ origin: "core" }, "origin"], [{ type: "stock.adjusted" }, "type"], [{ entity_version: 0 }, "entity_version"], [{ data: "x" }, "data"], [{ data: { blob: "x".repeat(70 * 1024) } }, "data_size"], [{ data: { total: "5.5" } }, "data.total"],
          [{ type: "depreciation.posted", data: { amount: null } }, "data.amount"]] as const) {
          const f = feed({ c0: { kind: "ok", events: [ev(A, 9, bad)], next: "c1", has_more: false } })
          expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ refused: `feed_contract:${field}` })
        }
        const down = feed({ c0: { kind: "retryable", reason: "http_503", status: 503 } })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: down.fetchPage })).toMatchObject({ refused: "feed_http_503" })
        expect(await inbound(A)).toEqual([])
        expect((await biz(A)).feed_cursor).toBe("c0")
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const audits = await gov.listAuditLogs({ capability: ERP_FEED_CAPABILITY, tenant_id: A }, { take: 50 })
        expect(audits.length).toBe(9)
        // Ids and reasons only, never the document content.
        expect(JSON.stringify(audits)).not.toMatch(/"total"|blob/)
        // The next good pull from the kept cursor succeeds and clears the error.
        const ok = feed({ c0: { kind: "ok", events: [ev(A, 1)], next: "c1", has_more: false } })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: ok.fetchPage })).toMatchObject({ applied: 1 })
        expect(await biz(A)).toMatchObject({ feed_cursor: "c1", feed_error_reason: null })
      })

      it("pulls every ready test business; one failure never stops the others", async () => {
        const fetchPage = async (_cfg: any, business: string): Promise<FeedPage> =>
          business === erpBusinessId(t.A.id) ? { kind: "permanent", reason: "http_422", status: 422 } : { kind: "ok", events: [ev(t.B.id, 5)], next: "b1", has_more: false }
        const r = await pullErpFeeds(c(), { env: ON, config: CFG, fetchPage })
        expect(r).toMatchObject({ applied: 1, refused: 1 })
        expect(await inbound(t.B.id)).toHaveLength(1)
        expect(await inbound(t.REAL.id)).toEqual([])
      })
      it("a cancellation supersedes its issue; a cancellation without cancels_event_id is refused", async () => {
        const A = t.A.id
        const issue = ev(A, 11, { data: { document: "ACC-SINV-11", total: 27.5, currency: "BHD" } })
        const cancel = ev(A, 11, { event_id: "erp:invoice:ACC-SINV-11:v2", entity_version: 2, type: "invoice.cancelled", timestamp: "2026-12-05T10:30:00Z",
          data: { document: "ACC-SINV-11", total: 27.5, currency: "BHD", cancels_event_id: "erp:invoice:ACC-SINV-11:v1" } })
        const f = feed({ START: { kind: "ok", events: [issue, cancel], next: "c1", has_more: false } })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ applied: 2, ignored_stale: 0 })
        // A late replay of the issue after the cancellation is a duplicate, never re-applied.
        await erp().updateErpBusinesses({ id: (await biz(A)).id, feed_cursor: null })
        expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })).toMatchObject({ applied: 0, duplicate: 2 })
        for (const [bad, field] of [[{ data: { total: 1 } }, "cancels_event_id"], [{ entity_version: 1 }, "entity_version"],
          [{ data: { total: 1, cancels_event_id: "erp:invoice:ACC-SINV-11:v1" } }, "cancels_event_id"]] as const) {
          const g = feed({ c1: { kind: "ok", events: [{ ...cancel, event_id: "erp:invoice:ACC-SINV-12:v2", ...bad }], next: "c2", has_more: false } })
          expect(await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: g.fetchPage })).toMatchObject({ refused: `feed_contract:${field}` })
        }
        expect((await erpFeedStatus(c(), A)).by_type).toEqual({ "invoice.issued": 1, "invoice.cancelled": 1 })
      })

      it("inbound reconciliation: matched, amount mismatch, missing in ERP, and totals against the feed", async () => {
        const A = t.A.id
        const mk = (n: number, total: number, extra: any = {}) => ev(A, n, { data: { document: `ACC-SINV-${n}`, total, currency: "BHD" }, ...extra })
        const cancel21 = mk(21, 10, { event_id: "erp:invoice:ACC-SINV-21:v2", entity_version: 2, type: "invoice.cancelled", data: { document: "ACC-SINV-21", total: 10, currency: "BHD", cancels_event_id: "erp:invoice:ACC-SINV-21:v1" } })
        const f = feed({ START: { kind: "ok", events: [mk(21, 10), cancel21, mk(22, 4.25), mk(23, 3)], next: "c1", has_more: false } })
        await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })
        const asked: string[][] = []
        const result = (totals: any): ((cfg: any, b: string, ids: string[]) => Promise<ReconcileResult>) => async (_cfg, _b, ids) => {
          asked.push(ids)
          return { kind: "ok", found: {
            "erp:invoice:ACC-SINV-21:v1": { amount: 10, cancelled: true, type: "invoice.issued" },
            "erp:invoice:ACC-SINV-21:v2": { amount: 10, cancelled: true, type: "invoice.cancelled" },
            "erp:invoice:ACC-SINV-22:v1": { amount: 4.5, cancelled: false, type: "invoice.issued" },
          } as any, missing: ["erp:invoice:ACC-SINV-23:v1"], totals: { feed: totals } } as any
        }
        // ERP has published one more invoice than Core holds: Core is behind, not in disagreement.
        const r1 = await reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: result({ invoice: { published: 4, published_amount: 22.25, cancelled: 1, cancelled_amount: 10 } }) })
        expect(r1).toMatchObject({ checked: 4, matched: 2, mismatch: 1, erp_missing: 1, totals: "behind" })
        expect(asked[0].sort()).toEqual(["erp:invoice:ACC-SINV-21:v1", "erp:invoice:ACC-SINV-21:v2", "erp:invoice:ACC-SINV-22:v1", "erp:invoice:ACC-SINV-23:v1"])
        expect(Object.fromEntries((await inbound(A)).map((r: any) => [r.event_id, r.reconcile_status]))).toEqual({
          "erp:invoice:ACC-SINV-21:v1": "matched", "erp:invoice:ACC-SINV-21:v2": "matched", "erp:invoice:ACC-SINV-22:v1": "mismatch", "erp:invoice:ACC-SINV-23:v1": "erp_missing",
        })
        // Matched rows are not asked again; Core holding more than the ERP published is a mismatch.
        const r2 = await reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: result({ invoice: { published: 2, published_amount: 14, cancelled: 1, cancelled_amount: 10 } }) })
        expect(asked[1].sort()).toEqual(["erp:invoice:ACC-SINV-22:v1", "erp:invoice:ACC-SINV-23:v1"])
        expect(r2.totals).toBe("mismatch")
        expect(await biz(A)).toMatchObject({ feed_reconcile_status: "mismatch" })
        expect((await erpFeedStatus(c(), A)).reconcile).toMatchObject({ rows: { matched: 2, mismatch: 1, erp_missing: 1 }, totals: "mismatch" })
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const disagreements = async () => (await gov.listAuditLogs({ capability: ERP_FEED_CAPABILITY, tenant_id: A }, { take: 50 })).filter((a: any) => a.error === "inbound_reconcile_disagreement")
        const audits = await disagreements()
        expect(audits.length).toBe(2)
        // The same disagreement on the next pass is not audited again.
        await reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: result({ invoice: { published: 2, published_amount: 14, cancelled: 1, cancelled_amount: 10 } }) })
        expect(await disagreements()).toHaveLength(2)
        expect(JSON.stringify(audits)).not.toMatch(/"total"|4\.25/)
        // Fewer in Core right after a pull that reached the end of the feed: events Core cannot reach, a mismatch.
        const r4 = await reconcileInbound(c(), A, { env: ON, config: CFG, caughtUp: true, reconcile: result({ invoice: { published: 4, published_amount: 22.25, cancelled: 1, cancelled_amount: 10 } }) })
        expect(r4.totals).toBe("mismatch")
        expect(await reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: result({ invoice: { published: 4, published_amount: 22.25, cancelled: 1, cancelled_amount: 10 } }) })).toMatchObject({ totals: "behind" })
        // Equal totals: matched. Gated like the pull: never for a business that is not a live merchant.
        expect((await reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: result({ invoice: { published: 3, published_amount: 17.25, cancelled: 1, cancelled_amount: 10 } }) })).totals).toBe("matched")
        expect(await reconcileInbound(c(), t.REAL.id, { env: ON, config: CFG, reconcile: result({}) })).toMatchObject({ skipped: "not_live_business" })
      })
      it("inbound reconciliation with several currencies: compared per currency, never as one sum", async () => {
        const A = t.A.id
        const mk = (n: number, total: number, currency: string) => ev(A, n, { data: { document: `ACC-SINV-${n}`, total, currency } })
        const f = feed({ START: { kind: "ok", events: [mk(31, 0.1, "BHD"), mk(32, 0.2, "BHD"), mk(33, 5, "USD")], next: "c1", has_more: false } })
        await pullErpFeed(c(), A, { env: ON, config: CFG, fetchPage: f.fetchPage })
        const run = async (by_currency?: Record<string, number>, rowCurrency = "USD") => {
          const found = Object.fromEntries([[31, 0.1, "BHD"], [32, 0.2, "BHD"], [33, 5, rowCurrency]].map(([n, amount, currency]) => [`erp:invoice:ACC-SINV-${n}:v1`, { amount, currency, cancelled: false }]))
          const invoice = { published: 3, published_amount: 5.3, cancelled: 0, cancelled_amount: 0, ...(by_currency ? { by_currency: Object.fromEntries(Object.entries(by_currency).map(([k, v]) => [k, { published_amount: v, cancelled_amount: 0 }])) } : {}) }
          return reconcileInbound(c(), A, { env: ON, config: CFG, reconcile: async () => ({ kind: "ok", found, missing: [], totals: { feed: { invoice } } }) as any })
        }
        expect(await run({ BHD: 0.3, USD: 5 }, "BHD")).toMatchObject({ matched: 2, mismatch: 1, totals: "matched" })
        expect((await run({ BHD: 5, USD: 0.3 })).totals).toBe("mismatch")
        // An ERP without the per-currency figures: no mixed sum is compared.
        expect((await run()).totals).toBe("matched")
      })

      it("the qa-shop opt-in sets the ERP profile once, on the test fixture only, and the sweep then requests its ledger", async () => {
        expect(await optInQaShop(c())).toEqual({ outcome: "absent" })
        const r = await provisionTenant(c(), { handle: "qa-shop", name: "QA Shop" })
        const out = await optInQaShop(c())
        expect(out.outcome).toBe("opted_in")
        const tenants: any = c().resolve(TENANT_MODULE)
        const [t] = await tenants.listTenants({ id: r.tenant.id }, { take: 1 })
        expect(t.settings).toMatchObject({ erp_profile: ERP_PROFILE, test_business: true })
        expect(await optInQaShop(c())).toEqual({ outcome: "already_set" })
        expect((await requestAutoProvisioning(c(), ON)).requested).toBe(1)
        expect(await biz(r.tenant.id)).toMatchObject({ state: "requested" })
      })
    })
  },
})
