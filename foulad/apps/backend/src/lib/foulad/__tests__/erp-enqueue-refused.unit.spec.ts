import type { EnqueueResult } from "../erp/outbox"
import { settleDeterministic, type EnqueueSettled } from "../erp/enqueue-settle"

const stored = { id: "erpo_1", event_id: "ord_1:invoiced", type: "order.invoiced", status: "sent", payload: { amount: "5.000" } }
const refused: EnqueueResult = { status: "refused", reason: "event_id_reused_with_different_payload", existing: stored }

const logger = () => { const warn = jest.fn(); return { warn, c: { resolve: (k: string) => (k === "logger" ? { warn, info: jest.fn() } : undefined) } } }

/** Every status, handled exhaustively: a caller of enqueueErpEvent cannot leave `refused` out and still compile. */
function describeOutcome(r: EnqueueResult): string {
  switch (r.status) {
    case "created": return `created ${r.row.event_id}`
    case "exists": return `exists ${r.row.event_id}`
    case "skipped": return `skipped ${r.reason}`
    case "refused": return `refused ${r.existing.event_id}`
    default: { const never: never = r; return never }
  }
}

describe("EnqueueResult is a discriminated union that forces callers to handle refused", () => {
  it("narrows every status", () => {
    expect(describeOutcome({ status: "created", row: stored })).toBe("created ord_1:invoiced")
    expect(describeOutcome({ status: "exists", row: stored })).toBe("exists ord_1:invoiced")
    expect(describeOutcome({ status: "skipped", reason: "disabled" })).toBe("skipped disabled")
    expect(describeOutcome(refused)).toBe("refused ord_1:invoiced")
  })

  it("does not compile when a caller reads the row without handling refused", () => {
    const read = (r: EnqueueResult) => {
      // @ts-expect-error `row` does not exist on the refused member, so ignoring refused is a compile error
      return r.status === "skipped" ? null : r.row
    }
    expect(read({ status: "created", row: stored })).toBe(stored)
  })
})

describe("settleDeterministic (deterministic emitters: the stored row stands)", () => {
  const cases: Array<[string, EnqueueResult, EnqueueSettled]> = [
    ["created", { status: "created", row: stored }, { status: "created", row: stored }],
    ["exists", { status: "exists", row: stored }, { status: "exists", row: stored }],
    ["skipped", { status: "skipped", reason: "disabled" }, { status: "skipped", reason: "disabled" }],
    ["refused", refused, { status: "exists", row: stored }],
  ]
  it.each(cases)("%s", (_n, input, expected) => {
    const { c } = logger()
    expect(settleDeterministic(c, input, "test")).toEqual(expected)
  })

  it("logs a refusal (event id and type only, never the payload) and logs nothing otherwise", () => {
    const l = logger()
    settleDeterministic(l.c, refused, "emit order.invoiced")
    expect(l.warn).toHaveBeenCalledTimes(1)
    const msg = String(l.warn.mock.calls[0][0])
    expect(msg).toContain("emit order.invoiced")
    expect(msg).toContain("ord_1:invoiced")
    expect(msg).not.toContain("5.000")
    const quiet = logger()
    settleDeterministic(quiet.c, { status: "exists", row: stored }, "x")
    expect(quiet.warn).not.toHaveBeenCalled()
  })

  it("survives a container without a logger", () => {
    expect(settleDeterministic({ resolve: () => { throw new Error("none") } }, refused, "x")).toEqual({ status: "exists", row: stored })
  })
})
