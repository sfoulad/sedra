import { disablePushForSessions, disablePushForUser, sanitizedReason } from "../push-devices"

const TOKEN = "ab".repeat(32)
const failing = () => {
  const warn = jest.fn()
  const access = { listPushDevices: async () => [{ id: "push_1", session_id: "s1", token: TOKEN }], updatePushDevices: async () => { throw Object.assign(new Error(`update failed, token ${TOKEN}`), { code: "XX000" }) } }
  return { warn, c: { resolve: (k: string) => (k === "logger" ? { warn } : access) } }
}

describe("push unregister failures are never silent and never log a token", () => {
  it("logs a sanitized reason and does not throw by default", async () => {
    const { c, warn } = failing()
    expect(await disablePushForSessions(c, ["s1"])).toBe(0)
    expect(await disablePushForUser(c, "u1")).toBe(0)
    expect(warn).toHaveBeenCalledTimes(2)
    for (const [msg] of warn.mock.calls) {
      expect(msg).toContain("Error/XX000")
      expect(msg).not.toContain(TOKEN)
    }
  })

  it("rethrows in strict mode (after logging)", async () => {
    const { c, warn } = failing()
    await expect(disablePushForUser(c, "u1", [], { strict: true })).rejects.toThrow()
    await expect(disablePushForSessions(c, ["s1"], { strict: true })).rejects.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("sanitizedReason keeps only the error class and a safe code", () => {
    expect(sanitizedReason(new Error(`x ${TOKEN}`))).toBe("Error")
    expect(sanitizedReason({ name: "QueryFailed", code: "23505" })).toBe("QueryFailed/23505")
    expect(sanitizedReason({ name: "E", code: "bad code with spaces and a token " + TOKEN })).toBe("E")
  })
})
