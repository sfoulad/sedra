import { sendError } from "../http"
import { diagnosticLine, errorClass } from "../safe-error"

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
  it("a message with line breaks and lines ending in :N:M is never logged (only real 'at' stack frames are)", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined)
    const err: any = new Error("failed for\nleak.person@racemail.io:12:34\n    at +97317000000:5:6\nrow (tenant_x/leak.person@racemail.io:99:1)")
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn(), req: { route: { path: "/a/:id?email=leak.person@racemail.io" }, headers: {} } }
    let line = ""
    try { sendError(res, err); line = String(spy.mock.calls[0]?.[0]) } finally { spy.mockRestore() }
    expect(line).not.toContain("leak.person")
    expect(line).not.toContain("97317000000")
    expect(line).not.toContain("tenant_x")
    expect(line).toContain("route=/a/:id")
    expect(line).toMatch(/frames=\S+:\d+/)
  })
  it("N-1: an at-less line AFTER the message that ends in :N:M is not a frame (the at-filter, not only the message skip, protects)", () => {
    const err: any = new Error("short")
    err.stack = "Error: short\n    at a (/w/src/a.ts:1:2)\nleak.person@racemail.io:12:34\n    at b (/w/src/b.ts:3:4)"
    const line = diagnosticLine(err, { headers: {} })
    expect(line).not.toContain("leak.person")
    expect(line).toContain("src/a.ts:1")
    expect(line).toContain("src/b.ts:3")
  })
  it("never throws and stays bounded: odd errors, throwing getters, huge lines, fragments, unsafe class text", () => {
    const hostile: any = {}
    Object.defineProperty(hostile, "stack", { get() { throw new Error("no") } })
    Object.defineProperty(hostile, "message", { get() { throw new Error("no") } })
    Object.defineProperty(hostile, "name", { get() { throw new Error("no") } })
    const nullProto = Object.create(null)
    nullProto.message = "leak.person@racemail.io"
    const big: any = new Error("x")
    big.stack = "Error: x\n    at " + "1:".repeat(100_000) + "x"
    const coded: any = new Error("m"); coded.code = "leak.person@racemail.io is bad"; coded.details = { reason: "+97317000000 failed" }
    const frag: any = new Error("m"); frag.stack = "Error: m\n    at f (/w/src/z.ts#leak.person@racemail.io:7:8)"
    const t0 = Date.now()
    for (const v of [hostile, nullProto, big, null, undefined, "a string", 42, { stack: 5, message: {} }]) expect(typeof diagnosticLine(v, { route: { get path() { throw new Error("x") } }, headers: {} })).toBe("string")
    expect(Date.now() - t0).toBeLessThan(1000)
    const c = diagnosticLine(coded, { headers: {} })
    expect(c).not.toContain("leak.person")
    expect(c).not.toContain("97317000000")
    expect(c).toContain("[redacted]")
    expect(diagnosticLine(frag, { headers: {} })).not.toContain("leak.person")
    expect(errorClass(coded)).not.toContain("leak.person")
  })
})
