import { emailConfigured, emailProvider, sendEmail } from "../email"

const CF = { CLOUDFLARE_EMAIL_ACCOUNT_ID: "acc", CLOUDFLARE_EMAIL_API_TOKEN: "fake-token", SEDRA_EMAIL_FROM: "no-reply@example.test" }
const RS = { RESEND_API_KEY: "fake-key", SEDRA_EMAIL_FROM: "no-reply@example.test" }
const msg = { to: "Shopper@example.test", subject: "Your code", text: "123456", devCode: "123456" }
const logger = { info: jest.fn() }
const c = { resolve: () => logger }
const fakeFetch = (status: number, body: any) => {
  const calls: any[] = []
  const f: any = async (url: string, init: any) => { calls.push({ url, init }); return { ok: status >= 200 && status < 300, status, json: async () => body } }
  return { f, calls }
}
const never: any = async () => { throw new Error("no network call expected") }

describe("email provider selection", () => {
  it("without SEDRA_EMAIL_PROVIDER keeps the old behaviour: Resend if configured, never Cloudflare", () => {
    expect(emailProvider({})).toBeNull()
    expect(emailProvider(RS)).toBe("resend")
    expect(emailProvider(CF)).toBeNull()
  })
  it("an explicit provider is used only when fully configured, with no fallback", () => {
    expect(emailProvider({ ...CF, SEDRA_EMAIL_PROVIDER: "cloudflare" })).toBe("cloudflare")
    expect(emailProvider({ ...RS, SEDRA_EMAIL_PROVIDER: "cloudflare" })).toBeNull()
    expect(emailProvider({ ...CF, ...RS, SEDRA_EMAIL_PROVIDER: "none" })).toBeNull()
    expect(emailProvider({ ...RS, SEDRA_EMAIL_PROVIDER: "smtp" })).toBeNull()
    expect(emailConfigured({ ...CF, SEDRA_EMAIL_PROVIDER: "Cloudflare" })).toBe(true)
  })
})

describe("sendEmail", () => {
  it("an unconfigured adapter makes no network call: dev log outside production, refusal in production", async () => {
    expect(await sendEmail(c, msg, { ...CF, NODE_ENV: "development" }, never)).toBe("dev_log")
    await expect(sendEmail(c, msg, { NODE_ENV: "production" }, never)).rejects.toMatchObject({ code: "conflict", details: { reason: "email_not_configured" } })
  })
  it("fails closed: a Railway deployment or an unset NODE_ENV refuses without a network call and logs nothing", async () => {
    logger.info.mockClear()
    for (const env of [{ RAILWAY_ENVIRONMENT: "production", NODE_ENV: "development" }, {}, { ...CF }]) {
      await expect(sendEmail(c, msg, env, never)).rejects.toMatchObject({ details: { reason: "email_not_configured" } })
    }
    expect(logger.info).not.toHaveBeenCalled()
  })
  it("existing unrelated Cloudflare variables never select a provider", () => {
    const unrelated = { CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_SAAS_API_TOKEN: "t", CLOUDFLARE_SAAS_ZONE_ID: "z", SEDRA_EMAIL_FROM: "no-reply@example.test" }
    expect(emailProvider(unrelated)).toBeNull()
    expect(emailProvider({ ...unrelated, SEDRA_EMAIL_PROVIDER: "cloudflare" })).toBeNull()
  })
  it("Cloudflare: documented endpoint and payload", async () => {
    const { f, calls } = fakeFetch(200, { success: true, errors: [], result: { delivered: ["shopper@example.test"], permanent_bounces: [], suppressed_recipients: [] } })
    expect(await sendEmail(c, msg, { ...CF, SEDRA_EMAIL_PROVIDER: "cloudflare" }, f)).toBe("email")
    expect(calls[0].url).toBe("https://api.cloudflare.com/client/v4/accounts/acc/email/sending/send")
    expect(calls[0].init.headers.authorization).toBe("Bearer fake-token")
    expect(JSON.parse(calls[0].init.body)).toEqual({ from: "no-reply@example.test", to: "Shopper@example.test", subject: "Your code", text: "123456" })
  })
  it("Cloudflare 10208 (Workers Free, unverified recipient) has its own reason", async () => {
    const { f } = fakeFetch(403, { success: false, errors: [{ code: 10208, message: "email.sending.error.email.recipient_plan_restricted" }] })
    await expect(sendEmail(c, msg, { ...CF, SEDRA_EMAIL_PROVIDER: "cloudflare" }, f)).rejects.toMatchObject({ details: { reason: "recipient_plan_restricted", provider: "cloudflare", provider_code: 10208 } })
  })
  it("Cloudflare throttling and suppressed recipients are reported", async () => {
    const t = fakeFetch(429, { success: false, errors: [{ code: 10004 }] })
    await expect(sendEmail(c, msg, { ...CF, SEDRA_EMAIL_PROVIDER: "cloudflare" }, t.f)).rejects.toMatchObject({ details: { reason: "rate_limited" } })
    const s = fakeFetch(200, { success: true, result: { delivered: [], suppressed_recipients: ["shopper@example.test"] } })
    await expect(sendEmail(c, msg, { ...CF, SEDRA_EMAIL_PROVIDER: "cloudflare" }, s.f)).rejects.toMatchObject({ details: { reason: "recipient_undeliverable" } })
  })
  it("Resend keeps its request shape", async () => {
    const { f, calls } = fakeFetch(200, { id: "x" })
    expect(await sendEmail(c, msg, RS, f)).toBe("email")
    expect(calls[0].url).toBe("https://api.resend.com/emails")
    expect(JSON.parse(calls[0].init.body).to).toEqual(["Shopper@example.test"])
    const bad = fakeFetch(500, {})
    await expect(sendEmail(c, msg, RS, bad.f)).rejects.toMatchObject({ details: { reason: "email_failed", provider: "resend" } })
  })
})
