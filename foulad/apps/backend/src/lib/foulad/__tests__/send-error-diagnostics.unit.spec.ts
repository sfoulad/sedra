import { sendError } from "../http"

describe("sendError diagnostics", () => {
  it("logs class, code, route template, request id and frames, and never the message text", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined)
    const err: any = new Error("insert into x values ('leak.person@racemail.io', '+97317000000') failed")
    err.code = "23505"
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn(), req: { route: { path: "/foulad/app/applications/:id/withdraw" }, originalUrl: "/foulad/app/applications/vapp_1/withdraw?email=leak.person@racemail.io", headers: { "x-request-id": "req-abc_123" } } }
    let line = ""
    try { sendError(res, err); line = String(spy.mock.calls[0]?.[0]) } finally { spy.mockRestore() }
    expect(line).not.toContain("leak.person")
    expect(line).not.toContain("97317000000")
    expect(line).not.toContain("insert into")
    expect(line).toContain("Error/23505")
    expect(line).toContain("route=/foulad/app/applications/:id/withdraw")
    expect(line).toContain("request_id=req-abc_123")
    expect(line).toMatch(/frames=\S+:\d+/)
    expect(res.status).toHaveBeenCalledWith(500)
  })
  it("never logs expected FouladErrors", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined)
    const { FouladError } = require("../errors")
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    let calls = -1
    try { sendError(res, new FouladError("conflict", "x")); calls = spy.mock.calls.length } finally { spy.mockRestore() }
    expect(calls).toBe(0)
  })
})
