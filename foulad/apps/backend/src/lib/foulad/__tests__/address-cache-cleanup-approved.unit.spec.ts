import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ADDRESS_MODULE } from "../../../modules/address"
import addressCacheCleanupApproved, {
  APPROVED_ID_HASHES, describeResult, hashId, matchesApproved, runApprovedCleanup,
} from "../../../migration-scripts/address-cache-cleanup-approved"

/** CORE-021: the owner-approved building-cache cleanup (6 unreferenced v1 entries, matched by exact hashes). */

const v1 = (id: string, key: string) => ({ id, country_code: "bh", key, status: "community", source: "pin", deleted_at: null as any })

/** In-memory address module + PG connection: every reference query returns no rows (nothing is referenced). */
function fakeContainer(rows: ReturnType<typeof v1>[], opts: { failList?: boolean; refRows?: any[] } = {}) {
  const calls = { list: 0, softDelete: [] as string[][] }
  const address = {
    listGeoBuildings: async () => {
      calls.list++
      if (opts.failList) throw Object.assign(new Error("relation geo_building at Road 12 Block 345 failed"), { code: "42P01" })
      return rows.filter((r) => !r.deleted_at).map((r) => ({ ...r }))
    },
    softDeleteGeoBuildings: async (ids: string[]) => {
      calls.softDelete.push([...ids])
      for (const r of rows) if (ids.includes(r.id)) r.deleted_at = new Date()
    },
  }
  const pg = { raw: async (sql: string) => ({ rows: /from "customer_address"/.test(sql) ? opts.refRows ?? [] : [] }) }
  const logs: string[] = []
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) }
  const container = {
    resolve: (k: string) => (k === ADDRESS_MODULE ? address : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === "logger" ? logger : undefined),
  }
  return { container, calls, logs, rows }
}

const ids = ["geob_a", "geob_b", "geob_c", "geob_d", "geob_e", "geob_f"]
const approved = ids.map(hashId)
const cacheOf = (list: string[]) => list.map((id, i) => v1(id, `${100 + i}|${200 + i}|${300 + i}`))

describe("owner-approved building-cache cleanup guard", () => {
  it("applies only when the candidates are exactly the approved set", () => {
    expect(matchesApproved(ids, approved)).toBe(true)
    expect(matchesApproved([...ids].reverse(), approved)).toBe(true)
  })
  it("refuses extra, missing, different or duplicated candidates", () => {
    expect(matchesApproved([...ids, "geob_x"], approved)).toBe(false)
    expect(matchesApproved(ids.slice(0, 5), approved)).toBe(false)
    expect(matchesApproved([...ids.slice(0, 5), "geob_x"], approved)).toBe(false)
    expect(matchesApproved([...ids.slice(0, 5), "geob_a"], approved)).toBe(false)
    expect(matchesApproved([], approved)).toBe(false)
  })
  it("pins the six hashes from the production dry run", () => {
    expect(APPROVED_ID_HASHES).toHaveLength(6)
    expect(new Set(APPROVED_ID_HASHES).size).toBe(6)
    for (const h of APPROVED_ID_HASHES) expect(h).toMatch(/^[0-9a-f]{12}$/)
  })
})

describe("owner-approved building-cache cleanup run", () => {
  it("soft-deletes exactly the matched ids, after a single audit (no second audit, no time-of-check gap)", async () => {
    const f = fakeContainer(cacheOf(ids))
    const r = await runApprovedCleanup(f.container, approved)
    expect(r).toEqual({ applied: true, reason: "applied", approved: 6, candidates: 6, matched: 6, soft_deleted: 6 })
    expect(f.calls.list).toBe(1)
    expect(f.calls.softDelete).toHaveLength(1)
    expect([...f.calls.softDelete[0]].sort()).toEqual([...ids].sort())
  })

  it("is idempotent: a second run finds no candidates and changes nothing", async () => {
    const f = fakeContainer(cacheOf(ids))
    await runApprovedCleanup(f.container, approved)
    const again = await runApprovedCleanup(f.container, approved)
    expect(again).toMatchObject({ applied: false, reason: "no_candidates", candidates: 0, soft_deleted: 0 })
    expect(f.calls.softDelete).toHaveLength(1)
  })

  it("changes nothing when an extra candidate exists (drift)", async () => {
    const f = fakeContainer(cacheOf([...ids, "geob_new"]))
    const r = await runApprovedCleanup(f.container, approved)
    expect(r).toMatchObject({ applied: false, reason: "candidates_differ", candidates: 7, matched: 6, soft_deleted: 0 })
    expect(f.calls.softDelete).toHaveLength(0)
  })

  it("changes nothing when an approved entry is no longer a candidate (now referenced)", async () => {
    const f = fakeContainer(cacheOf(ids), { refRows: [{ country_code: "bh", metadata: { block: "100", road: "200", building: "300" } }] })
    const r = await runApprovedCleanup(f.container, approved)
    expect(r).toMatchObject({ applied: false, reason: "candidates_differ", candidates: 5, matched: 5, soft_deleted: 0 })
    expect(f.calls.softDelete).toHaveLength(0)
  })

  it("fails closed on an error: nothing changed, no throw, only the error code is kept", async () => {
    const f = fakeContainer(cacheOf(ids), { failList: true })
    const r = await runApprovedCleanup(f.container, approved)
    expect(r).toMatchObject({ applied: false, reason: "error", error: "42P01", soft_deleted: 0 })
    expect(f.calls.softDelete).toHaveLength(0)
  })

  it("logs APPLIED or NOT applied with counts only (no ids, hashes, addresses or error messages)", async () => {
    const applied = describeResult({ applied: true, reason: "applied", approved: 6, candidates: 6, matched: 6, soft_deleted: 6 })
    expect(applied).toContain("APPLIED")
    expect(applied).toContain("soft_deleted=6")
    const skipped = describeResult({ applied: false, reason: "candidates_differ", approved: 6, candidates: 7, matched: 6, soft_deleted: 0 })
    expect(skipped).toContain("NOT applied (candidates_differ")
    expect(skipped).toContain("candidates=7")

    // The default export (what Medusa runs at deploy) against the real approved hashes: these fake rows do not match.
    for (const f of [fakeContainer(cacheOf(ids)), fakeContainer(cacheOf(ids), { failList: true })]) {
      await addressCacheCleanupApproved({ container: f.container as any })
      expect(f.logs).toHaveLength(1)
      expect(f.logs[0]).toMatch(/NOT applied/)
      expect(f.calls.softDelete).toHaveLength(0)
      for (const secret of [...ids, ...approved, ...APPROVED_ID_HASHES, "Road 12", "Block 345", "geo_building"]) expect(f.logs[0]).not.toContain(secret)
    }
  })
})
