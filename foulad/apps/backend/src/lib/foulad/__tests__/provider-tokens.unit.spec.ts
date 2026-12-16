/**
 * Sign in with Apple and Google ID tokens: signature, issuer, audience and nonce are all verified by Core (the MCP
 * gateway only forwards the token and the nonce bound to the authorization). The provider JWKS is replaced by a local
 * key; no network.
 */
import crypto from "crypto"
import jwt from "jsonwebtoken"

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
jest.mock("jwks-rsa", () => () => ({ getSigningKey: (_kid: string, cb: any) => cb(null, { getPublicKey: () => publicKey.export({ type: "spki", format: "pem" }) }) }))
jest.mock("../actor", () => ({ actorFromUser: jest.fn() }))
import { googleWebAudiences, logSafe, nonceCommitment, rejectToken, SEDRA_GOOGLE_WEB_CLIENT_ID, verifyApple, verifyGoogle } from "../app-auth"

const sign = (claims: Record<string, unknown>, key: crypto.KeyObject = privateKey) => jwt.sign({ sub: "user-1", email: "a@b.co", ...claims }, key.export({ type: "pkcs8", format: "pem" }) as string, { algorithm: "RS256", keyid: "k1", expiresIn: 300 })
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

describe("Sign in with Apple: issuer, audience, nonce and signature", () => {
  const prev = process.env.APPLE_AUDIENCES
  beforeAll(() => { process.env.APPLE_AUDIENCES = "one.sedra.web,one.sedra.app" })
  afterAll(() => { process.env.APPLE_AUDIENCES = prev })
  const ok = { iss: "https://appleid.apple.com", aud: "one.sedra.web", nonce: sha("raw-nonce") }
  it("accepts a token from Apple for a configured Services ID with the bound nonce", async () => {
    await expect(verifyApple(sign(ok), "raw-nonce")).resolves.toMatchObject({ provider: "apple", subject: "user-1" })
  })
  it("refuses another issuer, another audience, a different or missing nonce, and a foreign signature", async () => {
    await expect(verifyApple(sign({ ...ok, iss: "https://evil.example" }), "raw-nonce")).rejects.toThrow(/Invalid Apple identity token/)
    await expect(verifyApple(sign({ ...ok, aud: "com.other.app" }), "raw-nonce")).rejects.toThrow(/Invalid Apple identity token/)
    await expect(verifyApple(sign(ok), "other-nonce")).rejects.toThrow(/nonce/)
    await expect(verifyApple(sign(ok), undefined)).rejects.toThrow(/nonce/)
    await expect(verifyApple(sign({ ...ok, nonce: undefined }), "raw-nonce")).rejects.toThrow(/nonce/)
    await expect(verifyApple(sign(ok, other.privateKey), "raw-nonce")).rejects.toThrow(/Invalid Apple identity token/)
  })
})

describe("Google ID token: issuer, audience, nonce and signature", () => {
  const prev = process.env.GOOGLE_AUDIENCES
  beforeAll(() => { process.env.GOOGLE_AUDIENCES = "web.apps.googleusercontent.com" })
  afterAll(() => { process.env.GOOGLE_AUDIENCES = prev })
  const ok = { iss: "https://accounts.google.com", aud: "web.apps.googleusercontent.com", nonce: "bound-nonce-0123456789", email_verified: true }
  it("accepts both Google issuer forms for the configured web client with the bound nonce", async () => {
    await expect(verifyGoogle(sign(ok), "bound-nonce-0123456789")).resolves.toMatchObject({ provider: "google", subject: "user-1" })
    await expect(verifyGoogle(sign({ ...ok, iss: "accounts.google.com" }), "bound-nonce-0123456789")).resolves.toMatchObject({ provider: "google" })
  })
  it("refuses another issuer, another audience, a different or missing nonce, and a foreign signature", async () => {
    await expect(verifyGoogle(sign({ ...ok, iss: "https://evil.example" }), ok.nonce)).rejects.toThrow(/Invalid Google ID token/)
    await expect(verifyGoogle(sign({ ...ok, aud: "other.apps.googleusercontent.com" }), ok.nonce)).rejects.toThrow(/Invalid Google ID token/)
    await expect(verifyGoogle(sign(ok), "another-nonce-0123456789")).rejects.toThrow(/nonce/)
    // The gateway always sends the authorization's nonce: a token without one is refused.
    await expect(verifyGoogle(sign({ ...ok, nonce: undefined }), ok.nonce)).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign(ok, other.privateKey), ok.nonce)).rejects.toThrow(/Invalid Google ID token/)
  })
})

describe("Google web audiences need the raw nonce whose SHA-256 (hex) is the token's nonce; the iOS client does not", () => {
  const WEB = "159424665790-web.apps.googleusercontent.com"
  const IOS = "159424665790-ios.apps.googleusercontent.com"
  const MCP = SEDRA_GOOGLE_WEB_CLIENT_ID
  const prev = { aud: process.env.GOOGLE_AUDIENCES, web: process.env.GOOGLE_WEB_AUDIENCES, cust: process.env.CUSTOMER_GOOGLE_CLIENT_ID }
  let warn: jest.SpyInstance
  beforeAll(() => { process.env.GOOGLE_AUDIENCES = `${IOS}, ${WEB}, ${MCP}`; process.env.GOOGLE_WEB_AUDIENCES = WEB; delete process.env.CUSTOMER_GOOGLE_CLIENT_ID })
  afterAll(() => { process.env.GOOGLE_AUDIENCES = prev.aud; process.env.GOOGLE_WEB_AUDIENCES = prev.web; if (prev.cust === undefined) delete process.env.CUSTOMER_GOOGLE_CLIENT_ID; else process.env.CUSTOMER_GOOGLE_CLIENT_ID = prev.cust })
  beforeEach(() => { warn = jest.spyOn(console, "warn").mockImplementation(() => {}) })
  afterEach(() => warn.mockRestore())
  const RAW = "raw-nonce-kept-by-the-gateway-0123456789"
  const web = { iss: "https://accounts.google.com", aud: WEB, azp: WEB, nonce: sha(RAW), email_verified: true }
  const ios = { iss: "https://accounts.google.com", aud: IOS, azp: IOS, email_verified: true }
  const claimOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).nonce

  it("encodes the commitment as lowercase hex SHA-256, as for Apple", () => {
    expect(nonceCommitment("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  })
  it("refuses a web-audience token posted without a nonce", async () => {
    await expect(verifyGoogle(sign(web))).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign(web), "")).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign({ ...web, nonce: undefined }))).rejects.toThrow(/nonce/)
  })
  it("refuses a leaked web token replayed with the nonce copied from its own claim", async () => {
    const leaked = sign(web)
    await expect(verifyGoogle(leaked, claimOf(leaked))).rejects.toThrow(/nonce/)
    const mcp = sign({ ...web, aud: MCP, azp: MCP })
    await expect(verifyGoogle(mcp, claimOf(mcp))).rejects.toThrow(/nonce/)
  })
  it("refuses a web-audience token with the wrong raw nonce, a too-short one, or no nonce claim", async () => {
    await expect(verifyGoogle(sign(web), "another-raw-nonce-0123456789")).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign({ ...web, nonce: sha("short") }), "short")).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign({ ...web, nonce: undefined }), RAW)).rejects.toThrow(/nonce/)
    // The old scheme (raw nonce in the token, raw nonce posted) no longer works for a web client.
    await expect(verifyGoogle(sign({ ...web, nonce: RAW }), RAW)).rejects.toThrow(/nonce/)
  })
  it("accepts a web-audience token whose nonce is the SHA-256 of the raw nonce sent", async () => {
    await expect(verifyGoogle(sign(web), RAW)).resolves.toMatchObject({ provider: "google", subject: "user-1" })
  })
  it("requires the hashed nonce when only the authorized party (azp) is a web client", async () => {
    await expect(verifyGoogle(sign({ ...ios, azp: WEB }))).rejects.toThrow(/nonce/)
    await expect(verifyGoogle(sign({ ...ios, azp: WEB, nonce: sha(RAW) }), RAW)).resolves.toMatchObject({ provider: "google" })
  })
  it("still accepts an iOS-audience token without a nonce, as today", async () => {
    await expect(verifyGoogle(sign(ios))).resolves.toMatchObject({ provider: "google", subject: "user-1", emailVerified: true })
    await expect(verifyGoogle(sign({ ...ios, azp: undefined }))).resolves.toMatchObject({ provider: "google" })
    await expect(verifyGoogle(sign({ ...ios, nonce: "app-nonce-0123456789" }), "app-nonce-0123456789")).resolves.toMatchObject({ provider: "google" })
  })
  it("still enforces the hashed nonce for the Sedra MCP web client while GOOGLE_WEB_AUDIENCES is unset or lists another client", async () => {
    const mcp = { ...web, aud: MCP, azp: MCP }
    for (const v of [undefined, "", WEB]) {
      if (v === undefined) delete process.env.GOOGLE_WEB_AUDIENCES; else process.env.GOOGLE_WEB_AUDIENCES = v
      try {
        expect(googleWebAudiences()).toContain(MCP)
        await expect(verifyGoogle(sign(mcp))).rejects.toThrow(/nonce/)
        await expect(verifyGoogle(sign({ ...mcp, nonce: RAW }), RAW)).rejects.toThrow(/nonce/)
        await expect(verifyGoogle(sign(mcp), RAW)).resolves.toMatchObject({ provider: "google" })
      } finally { process.env.GOOGLE_WEB_AUDIENCES = WEB }
    }
  })
  it("treats the storefront client (CUSTOMER_GOOGLE_CLIENT_ID) as a web audience", async () => {
    const SHOP = "159424665790-shop.apps.googleusercontent.com"
    process.env.GOOGLE_AUDIENCES = `${IOS}, ${WEB}, ${MCP}, ${SHOP}`; process.env.CUSTOMER_GOOGLE_CLIENT_ID = SHOP
    try {
      const shop = { ...web, aud: SHOP, azp: SHOP }
      await expect(verifyGoogle(sign(shop))).rejects.toThrow(/nonce/)
      await expect(verifyGoogle(sign(shop), RAW)).resolves.toMatchObject({ provider: "google" })
    } finally { process.env.GOOGLE_AUDIENCES = `${IOS}, ${WEB}, ${MCP}`; delete process.env.CUSTOMER_GOOGLE_CLIENT_ID }
  })
  it("refuses a token whose authorized party (azp) is not an allowed client", async () => {
    await expect(verifyGoogle(sign({ ...ios, azp: "999-foreign.apps.googleusercontent.com" }))).rejects.toThrow("Invalid Google ID token")
    await expect(verifyGoogle(sign({ ...web, azp: "999-foreign.apps.googleusercontent.com" }), RAW)).rejects.toThrow("Invalid Google ID token")
  })
})

describe("A wrong-typed nonce is a 401 (unauthenticated), never a 500", () => {
  const WEB = SEDRA_GOOGLE_WEB_CLIENT_ID, IOS = "159424665790-ios.apps.googleusercontent.com"
  const prev = { g: process.env.GOOGLE_AUDIENCES, a: process.env.APPLE_AUDIENCES }
  beforeAll(() => { process.env.GOOGLE_AUDIENCES = `${IOS},${WEB}`; process.env.APPLE_AUDIENCES = "one.sedra.web" })
  afterAll(() => { process.env.GOOGLE_AUDIENCES = prev.g; process.env.APPLE_AUDIENCES = prev.a })
  const RAW = "raw-nonce-0123456789abcdef"
  const bad: unknown[] = [123, { a: 1 }, ["x"], true]
  it("Apple", async () => {
    const t = sign({ iss: "https://appleid.apple.com", aud: "one.sedra.web", nonce: sha(RAW) })
    for (const n of [...bad, ""]) await expect(verifyApple(t, n as any)).rejects.toMatchObject({ code: "unauthenticated", message: "Apple nonce mismatch" })
    await expect(verifyApple(t, RAW)).resolves.toMatchObject({ provider: "apple" })
  })
  it("Google web and iOS clients", async () => {
    const web = sign({ iss: "https://accounts.google.com", aud: WEB, azp: WEB, nonce: sha(RAW) })
    const ios = sign({ iss: "https://accounts.google.com", aud: IOS, azp: IOS, nonce: RAW })
    for (const n of bad) {
      await expect(verifyGoogle(web, n as any)).rejects.toMatchObject({ code: "unauthenticated", message: "Google nonce mismatch" })
      await expect(verifyGoogle(ios, n as any)).rejects.toMatchObject({ code: "unauthenticated", message: "Google nonce mismatch" })
    }
    await expect(verifyGoogle(ios, RAW)).resolves.toMatchObject({ provider: "google" })
  })
})

describe("Rejected-token log lines are sanitised", () => {
  let warn: jest.SpyInstance
  beforeEach(() => { warn = jest.spyOn(console, "warn").mockImplementation(() => {}) })
  afterEach(() => warn.mockRestore())
  it("strips control characters and truncates an attacker-controlled detail (e.g. a quoted kid)", () => {
    const kid = `evil\n[sedra] forged line\r\u0000\u2028${"x".repeat(1000)}`
    const e = rejectToken("google", "Invalid Google ID token", new Error(`Unable to find a signing key that matches '${kid}'`))
    expect(e.message).toBe("Invalid Google ID token")
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0][0])
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/)
    expect(line.length).toBeLessThan(260)
    expect(line).toMatch(/^\[sedra\] google token rejected: Error: Unable to find a signing key that matches 'evil \[sedra\] forged line/)
  })
  it("logSafe keeps short printable text unchanged", () => {
    expect(logSafe("jwt audience invalid. expected: a")).toBe("jwt audience invalid. expected: a")
    expect(logSafe("a\tb\nc")).toBe("a b c")
    expect(logSafe("y".repeat(300)).length).toBe(203)
  })
  it("logSafe strips bidirectional controls (U+202A-202E, U+2066-2069) that could reorder a log line", () => {
    const bidi = "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
    expect(logSafe(`kid '${bidi}abc'`)).toBe(`kid '${" ".repeat(9)}abc'`)
    rejectToken("apple", "Invalid Apple identity token", new Error(`no key for 'gnp.\u202eexe'`))
    expect(String(warn.mock.calls.at(-1)![0])).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
  })
})

describe("Rejected provider tokens never echo the library error (it names the configured audiences)", () => {
  const WEB = "159424665790-web.apps.googleusercontent.com"
  const prev = { g: process.env.GOOGLE_AUDIENCES, a: process.env.APPLE_AUDIENCES }
  let warn: jest.SpyInstance
  beforeAll(() => { process.env.GOOGLE_AUDIENCES = WEB; process.env.APPLE_AUDIENCES = "com.sedra.web,one.sedra.app" })
  afterAll(() => { process.env.GOOGLE_AUDIENCES = prev.g; process.env.APPLE_AUDIENCES = prev.a })
  beforeEach(() => { warn = jest.spyOn(console, "warn").mockImplementation(() => {}) })
  afterEach(() => warn.mockRestore())
  const messageOf = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection") }, (e: any) => String(e?.message))

  it("returns a fixed message for a wrong audience, issuer, signature or azp; details go to the server log only", async () => {
    const bad = [
      verifyGoogle(sign({ iss: "https://accounts.google.com", aud: "other.apps.googleusercontent.com" })),
      verifyGoogle(sign({ iss: "https://evil.example", aud: WEB })),
      verifyGoogle(sign({ iss: "https://accounts.google.com", aud: WEB }, other.privateKey)),
      verifyGoogle(sign({ iss: "https://accounts.google.com", aud: WEB, azp: "foreign" })),
    ]
    for (const p of bad) {
      const m = await messageOf(p)
      expect(m).toBe("Invalid Google ID token")
      expect(m).not.toMatch(/expected|apps\.googleusercontent|jwt|audience|issuer|signature/i)
    }
    const apple = await messageOf(verifyApple(sign({ iss: "https://appleid.apple.com", aud: "com.other.app", nonce: sha("raw-nonce") }), "raw-nonce"))
    expect(apple).toBe("Invalid Apple identity token")
    expect(apple).not.toMatch(/expected|com\.sedra\.web|one\.sedra\.app|jwt|audience/i)
    // The detail is logged server-side, without the token.
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n")
    expect(logged).toMatch(/audience invalid/)
    expect(logged).not.toMatch(/eyJ/)
  })
})
