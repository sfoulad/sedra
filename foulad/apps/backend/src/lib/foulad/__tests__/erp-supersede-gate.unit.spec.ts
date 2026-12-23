import { SUPERSEDE_BLOCKED_ENV, supersedeBlockedEnabled } from "../erp/supersede-gate"
import { supersedeBlockedEvent } from "../erp/supersede"

/** Owner directive 2026-12-23: accounting.supersede_blocked is OFF (dry run and execute) until its crash safety is verified. */
describe("accounting.supersede_blocked gate", () => {
  const input = { tenantId: "ten_a", originalEventId: "ref_x:refunded", newDate: "2026-11-02", reason: "Period reopened", by: "user_a" }
  const writes: string[] = []
  const container: any = {
    resolve: () => ({
      raw: async (sql: string) => { writes.push(sql); return { rows: [] } },
      createAuditLogs: async () => { writes.push("audit"); return {} },
      listErpOutboxEvents: async () => { writes.push("read"); return [] },
    }),
  }
  beforeEach(() => { writes.length = 0 })

  it("is off by default and for anything but exactly 'true'", () => {
    expect(SUPERSEDE_BLOCKED_ENV).toBe("SEDRA_ERP_SUPERSEDE_BLOCKED_ENABLED")
    expect(supersedeBlockedEnabled({} as any)).toBe(false)
    for (const v of ["", "false", "1", "on", "yes", "TRUE", "True", " true", "true ", "enabled"]) expect(supersedeBlockedEnabled({ [SUPERSEDE_BLOCKED_ENV]: v } as any)).toBe(false)
    expect(supersedeBlockedEnabled({ [SUPERSEDE_BLOCKED_ENV]: "true" } as any)).toBe(true)
  })

  it("refuses dry run and execute with supersede_disabled_pending_crash_safety, touching nothing", async () => {
    for (const dryRun of [true, false, undefined]) {
      for (const env of [{}, { [SUPERSEDE_BLOCKED_ENV]: "1" }, { [SUPERSEDE_BLOCKED_ENV]: "TRUE" }] as any[]) {
        await expect(supersedeBlockedEvent(container, { ...input, dryRun, env })).rejects.toMatchObject({ code: "forbidden", details: { reason: "supersede_disabled_pending_crash_safety" } })
      }
    }
    expect(writes).toEqual([])
  })

  it("refuses by default when no env is injected (process.env without the flag)", async () => {
    const saved = process.env[SUPERSEDE_BLOCKED_ENV]
    delete process.env[SUPERSEDE_BLOCKED_ENV]
    try {
      await expect(supersedeBlockedEvent(container, input)).rejects.toMatchObject({ details: { reason: "supersede_disabled_pending_crash_safety" } })
    } finally {
      if (saved !== undefined) process.env[SUPERSEDE_BLOCKED_ENV] = saved
    }
    expect(writes).toEqual([])
  })

  it("lets the call reach its own validation once the flag is exactly 'true'", async () => {
    await expect(supersedeBlockedEvent(container, { ...input, newDate: "2026-02-31", env: { [SUPERSEDE_BLOCKED_ENV]: "true" } as any })).rejects.toMatchObject({ details: { reason: "supersede_date_invalid" } })
  })
})
