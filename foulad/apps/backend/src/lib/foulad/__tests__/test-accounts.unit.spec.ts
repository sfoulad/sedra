import { isSeedEmail, isTestEmail } from "../test-accounts"
import { verifyDev } from "../app-auth"

describe("test accounts", () => {
  it("accepts only reserved test addresses", () => {
    for (const e of ["superadmin@foulad-os.test", "a@example.com", "b@x.example.org"]) expect(isTestEmail(e)).toBe(true)
    for (const e of ["dr.foulad@icloud.com", "sameh@foulad.com", "x@example.com.evil.net", "admin@foulad-os.dev", "a@notexample.com", "apple.0123456789abcdef@users.sedra.invalid"]) expect(isTestEmail(e)).toBe(false)
    expect(isSeedEmail("admin@foulad-os.dev")).toBe(true)
    expect(isSeedEmail("dr.foulad@icloud.com")).toBe(false)
  })

  describe("developer sign-in in production", () => {
    const env = { ...process.env }
    beforeEach(() => { process.env.FOULAD_DEV_AUTH_SECRET = "s".repeat(40); (process.env as any).NODE_ENV = "production" })
    afterAll(() => { process.env = env })
    it("never accepts the development secret (production only knows the QA secret, see qa-auth.unit.spec.ts)", () => {
      for (const e of ["dr.foulad@icloud.com", "qa@example.com"]) expect(() => verifyDev("s".repeat(40), e)).toThrow(/Not found/)
    })
  })
})
