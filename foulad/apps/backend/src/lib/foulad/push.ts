import { apnsPayload, enrich, type NotificationInput } from "./notification-meta"
import { wantsPush } from "./profile"
import http2 from "http2"
import jwt from "jsonwebtoken"
import { APP_ACCESS_MODULE } from "../../modules/app-access"
import { TENANT_MODULE } from "../../modules/tenant"
import { isTestTenantId, recipientsAllowedWithStats } from "./qa-visibility"
import { pushDevicesFor } from "./push-devices"
import { authorizedRecipients } from "./notification-scope"

/**
 * Apple Push Notification service (token-based auth, HTTP/2). Configure:
 * APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY (contents of the .p8), APNS_BUNDLE_ID.
 * Without them, notifications are skipped (logged) and nothing else is affected.
 */
const ACCOUNT_LEVEL_TYPES = new Set(["account_security", "platform_alert", "qa_monitoring", "verification_review", "application", "helpdesk_admin"])
let cached: { token: string; at: number } | null = null

export { pushDevicesFor }

/** Accepts the .p8 as full PEM, as PEM with literal "\\n", or as the bare base64 body (headers omitted). */
export function apnsPrivateKey() {
  const raw = (process.env.APNS_PRIVATE_KEY ?? "").replace(/\\n/g, "\n").trim()
  if (raw.includes("BEGIN")) return raw
  const body = raw.replace(/\s+/g, "")
  // Wrap the env-supplied body in PEM armour (no key material lives in source).
  const armour = (edge: "BEGIN" | "END") => `-----${edge} ${"PRIVATE"} KEY-----`
  return [armour("BEGIN"), ...(body.match(/.{1,64}/g) ?? []), armour("END")].join("\n")
}

/** Asks APNs to authenticate us using a deliberately invalid device token. 400 BadDeviceToken = key accepted. */
export async function apnsSelfCheck() {
  const fake = "0".repeat(64)
  const out: Record<string, any> = {}
  for (const host of ["api.sandbox.push.apple.com", "api.push.apple.com"]) out[host] = await send(host, fake, { aps: { alert: "check" } })
  return out
}
function providerToken() {
  if (cached && Date.now() - cached.at < 40 * 60e3) return cached.token
  const key = apnsPrivateKey()
  const token = jwt.sign({ iss: process.env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }, key, { algorithm: "ES256", header: { alg: "ES256", kid: process.env.APNS_KEY_ID! } })
  cached = { token, at: Date.now() }
  return token
}

export function pushConfigured() {
  return !!(process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID && process.env.APNS_PRIVATE_KEY && process.env.APNS_BUNDLE_ID)
}

/** Upper bound for one APNs delivery (connect, request and response together). A hung APNs endpoint must never hold a caller or a connection open. */
const apnsTimeoutMs = () => Number(process.env.APNS_TIMEOUT_MS ?? 10_000)

export function send(host: string, deviceToken: string, payload: object): Promise<{ status: number; reason?: string }> {
  return new Promise((resolve) => {
    let done = false
    let client: ReturnType<typeof http2.connect> | undefined
    const finish = (r: { status: number; reason?: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { client?.destroy() } catch { /* already closed */ }
      resolve(r)
    }
    const timer = setTimeout(() => finish({ status: 0, reason: "timeout" }), apnsTimeoutMs())
    try {
      client = http2.connect(`https://${host}`)
      client.on("error", () => finish({ status: 0, reason: "connect_error" }))
      const req = client.request({
        ":method": "POST", ":path": `/3/device/${deviceToken}`, authorization: `bearer ${providerToken()}`,
        "apns-topic": process.env.APNS_BUNDLE_ID!, "apns-push-type": "alert", "apns-priority": "10", "content-type": "application/json",
      })
      let status = 0, body = ""
      req.on("response", (h) => (status = Number(h[":status"])))
      req.on("data", (d) => (body += d))
      req.on("end", () => { let reason: string | undefined; try { reason = body ? JSON.parse(body).reason : undefined } catch { reason = "bad_response" } finish({ status, reason }) })
      req.on("error", () => finish({ status: 0, reason: "request_error" }))
      req.end(JSON.stringify(payload))
    } catch {
      finish({ status: 0, reason: "connect_error" })
    }
  })
}

/**
 * Stores an inbox entry for every recipient and sends APNs where configured and wanted. Every notification carries
 * tenant_id, data.specialist (where known), data.sender, data.target, severity and requires_action, and its push has
 * aps["thread-id"] (notification-meta.ts, docs/notifications.md). Callers may override severity and requires_action.
 */
export async function notifyUsers(container: any, userIds: string[], input: NotificationInput) {
  const logger = container.resolve("logger")
  let ids = [...new Set(userIds)].filter(Boolean)
  if (!ids.length) return { sent: 0 }
  const n = await enrich(container, input)
  // Tenant isolation (notification-scope.ts): only people entitled to this notification receive it. Fails closed.
  try {
    ids = await authorizedRecipients(container, n.tenant_id, ids, String(n.data.type ?? "general"))
  } catch (e: any) {
    logger.warn(`[sedra] notification recipients check failed, nothing sent: ${e?.message ?? e}`)
    ids = []
  }
  if (!ids.length) return { sent: 0 }
  // Test-business activity reaches QA identities only (qa-visibility.ts); account-level and platform alerts are unaffected.
  if (n.tenant_id && !ACCOUNT_LEVEL_TYPES.has(String(n.data.type))) {
    try {
      const r = await recipientsAllowedWithStats(container, n.tenant_id, ids)
      ids = r.ids
      if (r.isTest) logger.info(`[sedra] qa-isolation notify tenant=${n.tenant_id} type=${n.data.type ?? "general"} kept=${r.kept} dropped=${r.dropped} admins_in_input=${r.adminsInInput}`)
    } catch { ids = [] }
    if (!ids.length) return { sent: 0 }
  }
  const access = container.resolve(APP_ACCESS_MODULE)
  // Push honours each person's notification preferences; the inbox entry below is always written.
  const pushIds: string[] = []
  for (const id of ids) if (await wantsPush(container, id, n.data.type ?? "general")) pushIds.push(id)
  const devices = pushConfigured() && pushIds.length ? await pushDevicesFor(container, pushIds) : []
  const delivered = new Set<string>()
  const failed = new Set<string>()
  let sent = 0
  const payload = apnsPayload(n)
  for (const d of devices) {
    const host = d.environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com"
    const r = await send(host, d.token, payload)
    if (r.status === 200) { sent++; delivered.add(d.user_id) }
    else {
      failed.add(d.user_id)
      if (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered") await access.updatePushDevices({ id: d.id, enabled: false })
      else logger.warn(`[sedra] APNs ${r.status} ${r.reason ?? ""}`)
    }
  }
  if (!pushConfigured()) logger.info(`[sedra] push skipped (APNs not configured): "${n.title}" -> ${ids.length} user(s)`)
  // Inbox: every recipient gets a durable record, independent of push delivery.
  try {
    await access.createAppNotifications(ids.map((user_id) => ({
      user_id, tenant_id: n.tenant_id, type: n.data.type ?? "general", title: n.title, body: n.body, data: n.data,
      specialist: n.specialist, severity: n.severity, requires_action: n.requires_action, action_ref: n.action_ref,
      push_status: !pushConfigured() ? "not_configured" : delivered.has(user_id) ? "sent" : failed.has(user_id) ? "failed" : "no_device",
    })))
  } catch (e: any) {
    logger.error(`[sedra] notification inbox write failed: ${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`)
  }
  return { sent }
}

/**
 * Humans who should hear about a business event: that business's managers and owners (+ the vendor's team for vendor
 * events). Platform administrators are never added for their platform role (tenant isolation, notification-scope.ts);
 * one who is a member of the business is included as a member.
 */
export async function recipientsFor(container: any, tenantId: string, vendorId?: string | null) {
  const tenants = container.resolve(TENANT_MODULE)
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["manager", "owner"] }, { take: 200 })
  return members.filter((m: any) => !m.vendor_id || (vendorId && m.vendor_id === vendorId)).map((m: any) => m.actor_id)
}
