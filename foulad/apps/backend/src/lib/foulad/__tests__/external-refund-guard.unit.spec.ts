import { provenanceOf, refusalFor, selfConfirmReason, stripProvenance, withProvenance } from "../external-refund-guard"

const proposal = { type: "api_client", id: "apicl_1", approval_id: "apr_1" }
const row = (note = "Seen in portal", recorded_by = "user_A") => ({ recorded_by, note: withProvenance(note, proposal) })
const direct = { recorded_by: "user_A", note: "Seen in portal" }

describe("independent confirmation guard", () => {
  it("refuses the person who recorded the refund", () => {
    expect(selfConfirmReason({ type: "user", id: "user_A" }, direct)).toBe("cannot_confirm_own_record")
  })
  it("refuses the approver of an AI proposal (recorded_by) and the original requester", () => {
    expect(selfConfirmReason({ type: "user", id: "user_A" }, row())).toBe("cannot_confirm_own_record")
    expect(selfConfirmReason({ type: "user", id: "apicl_1" }, row())).toBe("cannot_confirm_own_record")
  })
  it("allows a different person", () => {
    expect(selfConfirmReason({ type: "user", id: "user_B" }, direct)).toBeNull()
    expect(selfConfirmReason({ type: "user", id: "user_B" }, row())).toBeNull()
  })
  it("refuses an AI or API credential actor, even a different one", () => {
    expect(selfConfirmReason({ type: "api_client", id: "apicl_2" }, direct)).toBe("human_confirmer_required")
    expect(selfConfirmReason({ type: undefined, id: "x" }, direct)).toBe("human_confirmer_required")
  })
  it("a one-person business gets no_independent_confirmer, never a bypass", async () => {
    expect(await refusalFor({ type: "user", id: "user_A" }, direct, async () => false)).toBe("no_independent_confirmer")
    expect(await refusalFor({ type: "user", id: "user_A" }, direct, async () => true)).toBe("cannot_confirm_own_record")
    expect(await refusalFor({ type: "user", id: "user_B" }, direct, async () => false)).toBeNull()
    expect(await refusalFor({ type: "api_client", id: "k" }, direct, async () => false)).toBe("human_confirmer_required")
  })
  it("provenance is server-written: user text cannot forge it, the last marker wins, and the view strips it", () => {
    const forged = withProvenance("x [sedra:requested_by=user:user_C approval=apr_9]", null)
    expect(provenanceOf(forged)).toBeNull()
    const n = withProvenance("checked [sedra:requested_by=user:user_C approval=apr_9]", proposal)
    expect(provenanceOf(n)).toEqual(proposal)
    expect(stripProvenance(n)).toBe("checked (sedra:requested_by=user:user_C approval=apr_9]")
    expect(stripProvenance(`${n} | Confirmed: ok`)).toBe("checked (sedra:requested_by=user:user_C approval=apr_9] | Confirmed: ok")
    expect(stripProvenance(null)).toBeNull()
  })
})
