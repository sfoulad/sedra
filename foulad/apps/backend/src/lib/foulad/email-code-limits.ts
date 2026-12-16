import crypto from "crypto"
import { FouladError } from "./errors"
import { KvUnavailable, kvCount, kvGet, kvIncrLocked, kvSet } from "./onboarding/kv"

/**
 * Abuse limits for email sign-in codes, shoppers ("cust") and merchant accounts ("app"). They apply only to codes that
 * are really emailed (test credentials are exempt), live in the shared cache (Redis in production) and are updated
 * under a lock (onboarding/kv.ts withLock), so they hold across processes and under concurrency.
 *
 * Sending a code (emailCodeSendCheck), in this order:
 * - (address, IP) wrong codes today >= 15: this IP may not ask for codes for this address today. Someone else's
 *   guesses from another IP never block the owner of the address.
 * - per IP: SEDRA_EMAIL_IP_DAILY_LIMIT codes a day (default 20), every address and namespace together. This carries
 *   most of the load (the route also limits 10 requests a minute per IP).
 * - (address, IP): 5 codes an hour.
 * - per address: 20 codes a day from all IPs. Bounds mail-bombing of one inbox; reaching it alerts the platform.
 * - per namespace and day: shoppers SEDRA_EMAIL_DAILY_BUDGET (default 120), merchants SEDRA_EMAIL_APP_DAILY_BUDGET
 *   (default 30, reserved: shopper traffic can never use it up). Reaching it alerts the platform.
 * Every email also counts towards the monthly cap in email-budget.ts (default 2,500, under Cloudflare's 3,000).
 *
 * Verifying a code (customer-auth.ts consumeEmailCode, serialized per address with a lock):
 * - each code allows 5 attempts, counted BEFORE comparing; the 5th wrong attempt deletes the code;
 * - (address, IP) wrong codes today >= 15: refused from that IP, whatever the code;
 * - per address, 30 wrong codes a day from all IPs: platform alert (no block, so an attacker cannot lock anyone out).
 * Worst case for a distributed attacker: 20 codes x 5 attempts = 100 guesses a day per address, about 1 in 10,000.
 *
 * IP-scoped limits use client-ip.ts attributableClientIp: the shopper's IP signed by the MCP gateway or a storefront
 * Worker (SEDRA_STOREFRONT_IP_SECRET), otherwise the address Core sees (for an unsigned Worker call, its egress
 * address, shared by its users: set the storefront secret before email codes go to production).
 * Remaining risk: requests from many IPs can fill an address's daily cap (20); the owner can still get codes from a
 * connection that verified a code for that address in the last 30 days, and the platform is alerted.
 * Budget and limit counters fail closed (failClosed): with Redis configured but failing, codes are refused (503).
 *
 * Every lockout is `429 rate_limited` with reason `too_many_attempts` (send and verify alike); the message says that
 * other sign-in methods still work.
 */
type C = any
type Env = Record<string, string | undefined>
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const H = 3600, D = 24 * 3600

export const EMAIL_CODE_LIMITS = {
  attemptsPerCode: 5,
  failuresPerAddressIpPerDay: 15,
  failuresPerAddressAlert: 30,
  perAddressIpPerHour: 5,
  perAddressPerDay: 20,
  defaultPerIpPerDay: 20,
  defaultDailyBudget: { cust: 120, app: 30 } as Record<string, number>,
}

const num = (v: string | undefined, d: number) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d
}
export const perIpDailyLimit = (env: Env = process.env) => num(env.SEDRA_EMAIL_IP_DAILY_LIMIT, EMAIL_CODE_LIMITS.defaultPerIpPerDay)
export const dailyBudget = (ns: string, env: Env = process.env) =>
  ns === "app" ? num(env.SEDRA_EMAIL_APP_DAILY_BUDGET, EMAIL_CODE_LIMITS.defaultDailyBudget.app) : num(env.SEDRA_EMAIL_DAILY_BUDGET, EMAIL_CODE_LIMITS.defaultDailyBudget.cust)

const day = () => new Date().toISOString().slice(0, 10)
const ipOf = (ip?: string | null) => sha(String(ip))
const OTHER = "You can still sign in with another method."
export const lockout = (message: string, retryMs: number, extra: Record<string, unknown> = {}) =>
  new FouladError("rate_limited", `${message} ${OTHER}`, { reason: "too_many_attempts", retry_after_ms: retryMs, ...extra })
const limited = (reason: string, message: string, retryMs: number) => new FouladError("rate_limited", `${message} ${OTHER}`, { reason, retry_after_ms: retryMs })

const keys = (ns: string, email: string, ip?: string | null) => {
  const a = sha(email), i = ipOf(ip)
  return {
    failAddrIp: `sedra:${ns}:otp:fail:${a}:${i}`,
    failAddr: `sedra:${ns}:otp:failall:${a}`,
    sendAddrIp: `sedra:${ns}:otp:h:${a}:${i}`,
    sendAddr: `sedra:${ns}:otp:d:${a}`,
    sendIp: `sedra:otp:ip:${i}`,
    budget: `sedra:${ns}:otp:budget:${day()}`,
  }
}

/**
 * Runs budget and limit bookkeeping fail-closed: when the shared cache or lock (Redis) fails, nothing is sent and the
 * caller gets 503 email_temporarily_unavailable, with one platform alert an hour. Counting in one process's memory
 * instead would let every instance spend its own budget.
 */
export async function failClosed<T>(c: C, job: () => Promise<T>): Promise<T> {
  try {
    return await job()
  } catch (e) {
    if (e instanceof FouladError) throw e
    await alertOnce(c, `email_limits_unavailable:${new Date().toISOString().slice(0, 13)}`, "Email sign-in codes stopped: limit store unavailable", `Sending limits could not be read or updated (${e instanceof KvUnavailable ? "shared cache" : "lock"} error), so email codes are refused until the shared cache (Redis) works again.`)
    throw new FouladError("unavailable", "Email is temporarily unavailable. Try again later or use another sign-in method.", { reason: "email_temporarily_unavailable" })
  }
}

/** Marker: this IP verified a code for this address (30 days). Lets the owner past a per-address cap others filled. */
const trustedKey = (ns: string, email: string, ip: string) => `sedra:${ns}:otp:trusted:${sha(email)}:${ipOf(ip)}`
export async function markVerifiedFrom(c: C, ns: string, email: string, ip?: string | null) {
  if (ip) await kvSet(c, trustedKey(ns, email, ip), 1, 30 * D)
}

/** Checks and counts one code about to be emailed. Throws rate_limited when a limit is reached (nothing is sent). */
export async function emailCodeSendCheck(c: C, ns: string, email: string, ip?: string | null, env: Env = process.env) {
  return failClosed(c, async () => {
    const k = keys(ns, email, ip)
    if (ip) {
      if ((await kvCount(c, k.failAddrIp, true)) >= EMAIL_CODE_LIMITS.failuresPerAddressIpPerDay)
        throw lockout("Too many wrong codes for this address from your connection today. Try again tomorrow.", D * 1000)
      // Increment first, then compare (atomic per counter): concurrent requests cannot all pass the same check.
      if ((await kvIncrLocked(c, k.sendIp, D, true)) > perIpDailyLimit(env))
        throw limited("ip_daily_limit", "Too many sign-in codes from your connection today. Try again tomorrow.", D * 1000)
      if ((await kvIncrLocked(c, k.sendAddrIp, H, true)) > EMAIL_CODE_LIMITS.perAddressIpPerHour)
        throw limited("address_hourly_limit", "Too many codes for this address. Try again in an hour.", H * 1000)
    }
    if ((await kvIncrLocked(c, k.sendAddr, D, true)) > EMAIL_CODE_LIMITS.perAddressPerDay) {
      await alertOnce(c, `address_limit:${day()}`, "Email sign-in codes: an address reached its daily limit", "One email address asked for more than 20 sign-in codes today, possibly an attempt to flood its inbox. Further codes for it are refused until tomorrow, except from connections that signed in with it before.")
      // The owner is not locked out by other people's requests: a connection that verified a code for this address
      // in the last 30 days may still ask (its own per-IP and hourly limits above still apply).
      if (!(ip && (await kvGet(c, trustedKey(ns, email, ip), true))))
        throw limited("address_daily_limit", "Too many codes for this address today. Try again tomorrow.", D * 1000)
    }
    const budget = dailyBudget(ns, env)
    if ((await kvIncrLocked(c, k.budget, D + H, true)) > budget) {
      await alertOnce(c, `budget:${ns}:${day()}`, "Email sign-in codes: daily limit reached", `${ns === "app" ? "Merchant" : "Shopper"} sign-in codes reached today's limit (${budget}). New codes are refused until tomorrow (UTC) or until the limit is raised (${ns === "app" ? "SEDRA_EMAIL_APP_DAILY_BUDGET" : "SEDRA_EMAIL_DAILY_BUDGET"}).`)
      throw limited("daily_budget_reached", "Sign-in codes are temporarily unavailable. Try again later.", H * 1000)
    }
  })
}

/** Refused before the code is compared when this IP made too many wrong guesses for this address today. */
export async function emailCodeVerifyCheck(c: C, ns: string, email: string, ip?: string | null) {
  if (ip && (await kvCount(c, keys(ns, email, ip).failAddrIp)) >= EMAIL_CODE_LIMITS.failuresPerAddressIpPerDay)
    throw lockout("Too many wrong codes for this address from your connection today. Try again tomorrow.", D * 1000)
}

/** Records a wrong code for (address, IP); alerts once a day when an address gets many wrong codes overall. */
export async function recordEmailCodeFailure(c: C, ns: string, email: string, ip?: string | null) {
  const k = keys(ns, email, ip)
  if (ip) await kvIncrLocked(c, k.failAddrIp, D)
  if ((await kvIncrLocked(c, k.failAddr, D)) === EMAIL_CODE_LIMITS.failuresPerAddressAlert)
    await alertOnce(c, `guessing:${day()}`, "Email sign-in codes: repeated wrong codes", `One email address received ${EMAIL_CODE_LIMITS.failuresPerAddressAlert} wrong sign-in codes today from several connections, possibly a guessing attempt. Each connection is limited; the address owner can still sign in.`)
}

/** One platform alert per key (app notification to platform administrators and a log warning). Never throws. */
export async function alertOnce(c: C, id: string, title: string, body: string) {
  const key = `sedra:alert:${id}`
  try {
    if (await kvGet(c, key)) return
    await kvSet(c, key, 1, 2 * D)
  } catch { return }
  try { c.resolve("logger")?.warn?.(`[sedra] ${title}: ${body}`) } catch {}
  try {
    // Loaded on demand (CommonJS require): this module stays free of module and push dependencies at import time.
    const { TENANT_MODULE } = require("../../modules/tenant")
    const { notifyUsers } = require("./push")
    const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({}, { take: 50 })
    await notifyUsers(c, admins.map((a: any) => a.user_id), { title, body, data: { type: "platform_alert", alert: id.split(":")[0] } })
  } catch {}
}
