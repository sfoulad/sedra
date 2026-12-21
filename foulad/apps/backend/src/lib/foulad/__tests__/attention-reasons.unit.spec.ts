import { USER_DECISION_REF, attentionReasonsOf, isBlockedOnUser } from "../workforce/attention-reasons"

describe("isBlockedOnUser", () => {
  const ref = [{ type: USER_DECISION_REF, note: "Choose the discount" }]
  it("raises the hand only for a blocked task that waits for a person's decision", () => {
    expect(isBlockedOnUser({ status: "blocked", refs: ref })).toBe(true)
  })
  it("does not raise it for ordinary, in-progress or internally blocked tasks", () => {
    expect(isBlockedOnUser({ status: "todo", refs: null })).toBe(false)
    expect(isBlockedOnUser({ status: "in_progress", refs: [] })).toBe(false)
    expect(isBlockedOnUser({ status: "blocked", refs: [{ type: "approval", id: "apr_1" }] })).toBe(false)
    expect(isBlockedOnUser({ status: "blocked", refs: null })).toBe(false)
  })
  it("ignores the decision marker once the task is no longer blocked", () => {
    expect(isBlockedOnUser({ status: "done", refs: ref })).toBe(false)
    expect(isBlockedOnUser({ status: "cancelled", refs: ref })).toBe(false)
  })
})

describe("attentionReasonsOf", () => {
  it("is null unless the state is attention", () => {
    for (const s of ["idle", "working", "queued"]) expect(attentionReasonsOf(s, { alerts: 2, approvals: 1, tasks: 1 })).toBeNull()
  })

  it("lists exactly the conditions that are present, with codes, counts and both languages", () => {
    const r = attentionReasonsOf("attention", { alerts: 0, approvals: 1, tasks: 3 })!
    expect(r.map((x) => x.code)).toEqual(["pending_approvals", "tasks_waiting_on_you"])
    expect(r.map((x) => x.count)).toEqual([1, 3])
    for (const x of r) {
      expect(x.message.en.length).toBeGreaterThan(0)
      expect(x.message.ar.length).toBeGreaterThan(0)
    }
    expect(r[0].target).toEqual({ type: "approvals" })
  })

  it("uses singular and plural wording", () => {
    expect(attentionReasonsOf("attention", { alerts: 1, approvals: 0, tasks: 0 })![0].message.en).toBe("1 open alert needs a decision")
    expect(attentionReasonsOf("attention", { alerts: 2, approvals: 0, tasks: 0 })![0].message.en).toBe("2 open alerts need a decision")
  })
})
