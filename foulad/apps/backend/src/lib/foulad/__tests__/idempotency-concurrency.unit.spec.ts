import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { invoke } from "../pipeline"
import { defineCapability } from "../registry"

/** Calls that share an idempotency key are processed one at a time. */
let runs = 0
defineCapability({
  name: "zz_test.counter.add", title: "Add one", description: "Test only.", action: "write", scope: "catalog:write", minRole: "viewer", tenantScoped: false,
  input: z.object({}).strict(),
  handler: async () => {
    await new Promise((r) => setTimeout(r, 20))
    return { runs: ++runs }
  },
})

defineCapability({
  name: "zz_test.counter.other", title: "Add one elsewhere", description: "Test only.", action: "write", scope: "catalog:write", minRole: "viewer", tenantScoped: false,
  input: z.object({}).strict(),
  handler: async () => ({ runs: ++runs }),
})

function container() {
  const records: any[] = []
  const queues = new Map<string, Promise<unknown>>()
  const gov = {
    listIdempotencyRecords: async (f: any) => records.filter((r) => r.actor_id === f.actor_id && r.key === f.key),
    createIdempotencyRecords: async (r: any) => { records.push(r) },
    createAuditLogs: async () => ({ id: "aud_1" }),
  }
  const locking = {
    execute: (key: string, job: () => Promise<unknown>) => {
      const next = (queues.get(key) ?? Promise.resolve()).then(job)
      queues.set(key, next.catch(() => undefined))
      return next
    },
  }
  return { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === Modules.LOCKING ? locking : { error: () => undefined }) } as any
}

const actor: any = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: {} }
const call = (c: any, key: string) => invoke(c, actor, { capability: "zz_test.counter.add", input: {}, idempotency_key: key }, { channel: "test" })

describe("idempotency under concurrency", () => {
  it("runs the handler once for six overlapping calls with one key and answers the rest as replays", async () => {
    runs = 0
    const c = container()
    const all = await Promise.all(Array.from({ length: 6 }, () => call(c, "same-key-0001")))
    expect(runs).toBe(1)
    expect(all.map((r) => r.status).sort()).toEqual(["replayed", "replayed", "replayed", "replayed", "replayed", "success"])
  })

  it("shares the key across capabilities", async () => {
    runs = 0
    const c = container()
    const [a, b] = await Promise.all([call(c, "shared-key-0001"), invoke(c, actor, { capability: "zz_test.counter.other", input: {}, idempotency_key: "shared-key-0001" }, { channel: "test" })])
    expect(runs).toBe(1)
    expect(a.status).toBe("success")
    expect(b.error).toMatchObject({ code: "idempotency_conflict" })
  })

  it("runs nothing when the key cannot be locked", async () => {
    runs = 0
    const c = container()
    const resolve = c.resolve
    c.resolve = (k: string) => (k === Modules.LOCKING ? { execute: async () => { throw new Error("Timed-out acquiring lock.") } } : resolve(k))
    const r = await call(c, "busy-key-0001")
    expect(runs).toBe(0)
    expect(r.error).toMatchObject({ code: "conflict", details: { reason: "request_in_progress" } })
  })
})
