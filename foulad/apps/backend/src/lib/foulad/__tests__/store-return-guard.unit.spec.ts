import { asksToReceive, storeReturnRefuseReceiveNow } from "../store-return-guard"

describe("store return guard: receive_now", () => {
  it.each([true, "true", "false", "", 1, 0, [], [true], [false], {}])("refuses receive_now = %p", (v) => {
    expect(asksToReceive({ receive_now: v })).toBe(true)
  })

  it.each([{}, { receive_now: false }, { receive_now: null }, { receive_now: undefined }, undefined, null, "receive_now=true"])(
    "leaves %p to Medusa",
    (body) => {
      expect(asksToReceive(body)).toBe(false)
    }
  )

  it("answers 403 receive_not_allowed without calling the next handler or resolving anything", () => {
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn() }
    const next = jest.fn()
    const scope = { resolve: jest.fn() }
    storeReturnRefuseReceiveNow({ body: { receive_now: true }, scope } as any, res, next)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json.mock.calls[0][0].error.details.reason).toBe("receive_not_allowed")
    expect(next).not.toHaveBeenCalled()
    expect(scope.resolve).not.toHaveBeenCalled()
  })
})
