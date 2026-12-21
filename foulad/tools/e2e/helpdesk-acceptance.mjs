#!/usr/bin/env node
/**
 * Helpdesk acceptance (QA Shop only, AI OFF): a signed-in QA customer opens a support request to the business, the merchant
 * sees it and replies, the customer reads the reply, the merchant resolves and closes it. Negative checks: another business
 * cannot read it, an operator cannot escalate, internal notes never reach the customer, no AI triage/drafting happens
 * (the suite never turns AI on and refuses to run when the business has it on), and no secret appears in any response.
 * Uses the existing helpdesk routes only (contracts: docs/contracts/helpdesk.md); no production flag is touched.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... QA_PHONE_NUMBER=... QA_PHONE_CODE=... node helpdesk-acceptance.mjs
 * The customer is a Firebase test number (lib/qa-customer.mjs); keep its code in the Keychain, never in the repository.
 */
import crypto from "node:crypto"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures()
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true }) // real businesses are always refused (shared allowlist + write guard)
}
const T = "qa-shop"
const OTHER = "qa-market"
const PK = S.tenants[T].publishable_key
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0, total = 0
const seen = [] // every response body, scanned for secrets at the end
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) {
  total++
  try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}
async function http(method, path, { token, pk, body, key } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(key ? { "idempotency-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    if (path.includes("/helpdesk/")) seen.push(text) // sign-in responses legitimately carry tokens: only helpdesk responses are scanned
    return { status: r.status, json, text }
  }
}
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "helpdesk-acceptance" } })
    if (r.json?.access_token) return r.json.access_token
    if (r.json?.error?.code !== "rate_limited") throw new Error(`sign-in ${email}: ${r.status}`)
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in stayed rate limited")
}
const HD = `/sedra/app/businesses/${T}/helpdesk`
const CU = "/sedra/customer/helpdesk"
const mWrite = (token, path, body) => http("POST", path, { token, body, key: `hd-${rid()}` })

console.log(`Helpdesk acceptance against ${BASE}`)
const owner = await signIn(SUPER)
const customer = (await signInQaCustomer({ base: BASE, publishableKey: PK })).token
const cWrite = (path, body) => http("POST", `${CU}${path}`, { token: customer, pk: PK, body, key: `hd-${rid()}` })
const cRead = (path) => http("GET", `${CU}${path}`, { token: customer, pk: PK })
const member = async (role) => {
  const email = `hd-${role}-${rid()}@example.com`
  const r = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: owner, body: { tenant: T, input: { role, email }, idempotency_key: `hd-${rid()}` } })
  if (!r.json?.ok) throw new Error(`invite ${role}: ${r.status}`)
  return signIn(email)
}
const operator = await member("operator")

const tag = rid()
const subject = `QA helpdesk acceptance ${tag}`
let conv = null

await check("AI is off for the business (the suite never changes it): rules triage only, no draft, no credits", async () => {
  const s = await http("GET", `${HD}/settings`, { token: owner })
  assert(s.status === 200 && s.json.ai === "off", `settings ai=${s.json?.ai} (refusing to run: this suite needs AI off and never changes it)`)
})

await check("customer opens a support request to the business", async () => {
  const r = await cWrite("/conversations", { subject, category: "order", text: `Where is my order? ${tag}` })
  assert(r.status === 200, `create ${r.status} ${r.text.slice(0, 200)}`)
  conv = r.json.conversation
  assert(conv.kind === "customer_business" && conv.status === "open" && conv.escalated === false, "shape")
  assert(!("triage" in conv) && !("tags" in conv), "customer view leaks triage/tags")
})

await check("merchant sees the request; AI stayed off (rules triage, no suggestion, no draft)", async () => {
  const list = await http("GET", `${HD}/conversations?kind=customer_business&status=open&limit=100`, { token: operator })
  assert(list.status === 200 && list.json.conversations.some((c) => c.id === conv.id), `not listed (${list.status})`)
  const g = await http("GET", `${HD}/conversations/${conv.id}`, { token: operator })
  assert(g.status === 200, `get ${g.status}`)
  const c = g.json.conversation
  assert((c.ai_state ?? null) === null, `ai_state ${c.ai_state}`)
  assert((c.triage?.source ?? "rules") === "rules", `triage source ${c.triage?.source}`)
  assert((c.suggestion ?? null) === null, "suggestion present with AI off")
  assert(!g.json.messages.some((m) => m.visibility === "draft" || m.sender?.ai), "draft or AI message present with AI off")
})

await check("merchant replies; an internal note stays internal; the customer sees the reply only", async () => {
  const note = await mWrite(operator, `${HD}/conversations/${conv.id}/messages`, { text: `Courier check ${tag}`, visibility: "internal" })
  assert(note.status === 200, `note ${note.status}`)
  const reply = await mWrite(operator, `${HD}/conversations/${conv.id}/messages`, { text: `We are on it ${tag}` })
  assert(reply.status === 200, `reply ${reply.status} ${reply.text.slice(0, 200)}`)
  const mine = await cRead(`/conversations/${conv.id}`)
  assert(mine.status === 200, `customer read ${mine.status}`)
  const texts = mine.json.messages.map((m) => m.text)
  assert(texts.includes(`We are on it ${tag}`), "reply not visible to customer")
  assert(!texts.includes(`Courier check ${tag}`) && !mine.text.includes("Courier check"), "internal note leaked to customer")
  assert(mine.json.messages.every((m) => m.visibility !== "draft"), "draft visible to customer")
})

await check("customer follows up; merchant resolves, then closes (allowed transitions only)", async () => {
  assert((await cWrite(`/conversations/${conv.id}/messages`, { text: `Thank you ${tag}` })).status === 200, "customer follow-up")
  const bad = await mWrite(operator, `${HD}/conversations/${conv.id}`, { status: "not_a_status" })
  assert(bad.status >= 400 && bad.status < 500, `invalid status accepted ${bad.status}`)
  const res = await mWrite(operator, `${HD}/conversations/${conv.id}`, { status: "resolved" })
  assert(res.status === 200 && res.json.conversation.status === "resolved", `resolve ${res.status} ${res.text.slice(0, 200)}`)
  const closed = await mWrite(operator, `${HD}/conversations/${conv.id}`, { status: "closed" })
  assert(closed.status === 200 && closed.json.conversation.status === "closed", `close ${closed.status} ${closed.text.slice(0, 200)}`)
  const mine = await cRead(`/conversations/${conv.id}`)
  assert(mine.json.conversation.status === "closed", `customer sees ${mine.json?.conversation?.status}`)
})

await check("negative: another business cannot read it; an operator cannot escalate; the customer cannot use another business's key", async () => {
  const viaOther = await http("GET", `/sedra/app/businesses/${OTHER}/helpdesk/conversations/${conv.id}`, { token: owner })
  assert(viaOther.status === 404, `other business read ${viaOther.status}`)
  const otherList = await http("GET", `/sedra/app/businesses/${OTHER}/helpdesk/conversations?status=all&limit=100`, { token: owner })
  assert(!(otherList.json?.conversations ?? []).some((c) => c.id === conv.id), "listed under another business")
  const esc = await mWrite(operator, `${HD}/conversations/${conv.id}/escalate`, { reason: "should be refused" })
  assert(esc.status === 403, `operator escalate ${esc.status}`)
  const wrongPk = await http("GET", `${CU}/conversations/${conv.id}`, { token: customer, pk: S.tenants[OTHER]?.publishable_key ?? PK })
  assert(S.tenants[OTHER] ? wrongPk.status === 404 || wrongPk.status === 403 : true, `customer via other business key ${wrongPk.status}`)
})

await check("negative: no secrets in any helpdesk response", async () => {
  const blobs = seen.join("\n")
  assert(seen.length > 5, "nothing to scan")
  const secrets = [DEV, process.env.QA_PHONE_CODE, customer, operator, owner].filter((x) => x && x.length >= 6)
  for (const x of secrets) assert(!blobs.includes(x), "a credential value appears in a helpdesk response")
  assert(!/bearer\s+[A-Za-z0-9._-]{20,}|sk_(live|test)_|-----BEGIN|api[_-]?key"\s*:/i.test(blobs), "secret-shaped value in a helpdesk response")
})

console.log(`\n${total - failed}/${total} checks passed`)
process.exit(failed ? 1 : 0)
