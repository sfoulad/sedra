import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow, updateUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { issueSession } from "../../../src/lib/foulad/app-auth"
import { APP_ACCESS_MODULE } from "../../../src/modules/app-access"
import { TENANT_MODULE } from "../../../src/modules/tenant"
import { ONBOARDING_MODULE } from "../../../src/modules/onboarding"
import { HELPDESK_MODULE } from "../../../src/modules/helpdesk"
import { WEBSITE_MODULE } from "../../../src/modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../../src/modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../../src/modules/merchant-payments"
import { ERP_MODULE } from "../../../src/modules/erp"

/** Synthetic personal data in every place account deletion must reach, plus kept financial and audit rows. Shared by the deletion specs. */
export const KEPT_TABLES = new Set(["foulad_payment_record", "foulad_idempotency_record"])

export async function row(c: any, sql: string, args: any[] = []) {
  return (await (c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw(sql, args)).rows as any[]
}

/** Tables whose text or jsonb columns contain `marker`, with the row count. */
export async function sweep(c: any, marker: string) {
  const cols = await row(c, `select c.table_name, c.column_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')`)
  const byTable = new Map<string, string[]>()
  for (const x of cols) byTable.set(x.table_name, [...(byTable.get(x.table_name) ?? []), x.column_name])
  const hits: Record<string, number> = {}
  for (const [t, cs] of byTable) {
    const [{ n }] = await row(c, `select count(*)::int as n from "${t}" where ${cs.map((x) => `"${x}"::text ilike ?`).join(" or ")}`, cs.map(() => `%${marker}%`))
    if (n) hits[t] = n
  }
  return hits
}

export async function fingerprint(c: any, table: string, ids: string[]) {
  if (!ids.length) return "none"
  return (await row(c, `select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) as h from "${table}" t where t.id = any(?)`, [ids]))[0].h as string
}

export async function mkUser(c: any, email: string, extra: Record<string, any> = {}) {
  const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email, ...extra }] } as any })
  return result[0].id as string
}

/** A person with the marker in every personal field, an owner of `tid` next to `coOwner`, and kept rows referencing them. */
export async function seedPerson(c: any, o: { tid: string; coOwner: string; marker: string; other: string; avatar?: string }) {
  const { tid, coOwner: co, marker, other } = o
  const tenants = c.resolve(TENANT_MODULE) as any
  const email = `${marker}.person@racemail.io`
  const u = await mkUser(c, email, { first_name: `First${marker}`, last_name: `Last${marker}`, avatar_url: o.avatar ?? `https://media.test/avatars/${marker}.png` })
  await tenants.createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: u, role: "owner" })
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: u, metadata: {
    sedra_profile: { display_name: `Name ${marker}`, phone: `+97300${marker}`, locale: "en", preferences: { notifications: { orders: false } } },
    sedra_email_proven: email, sedra_email_proven_at: new Date().toISOString(),
  } }] } as any })
  await (c.resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "emailpass", entity_id: email, provider_metadata: { password: "x" } }], app_metadata: { user_id: u } }])
  const cu = await (c.resolve(Modules.CUSTOMER) as any).createCustomers({ email: `${other}.shopper@example.test`, first_name: `Shop${other}`, metadata: { sedra_merchant_user_id: u } })
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: u, metadata: { sedra_customer_id: cu.id } }] } as any })
  const ac = c.resolve(APP_ACCESS_MODULE) as any
  await ac.createAppIdentities([{ provider: "email", subject: email, email, user_id: u, display_name: `Name ${marker}` }, { provider: "phone", subject: `phone:${marker}`, user_id: u }])
  await ac.createUsernames({ key: marker, username: marker, owner_type: "person", owner_id: u, claimed_at: new Date() })
  await (c.resolve(ONBOARDING_MODULE) as any).createPhoneVerifications({ user_id: u, phone_e164: `+973${marker}`, provider: "test", verified_at: new Date() })
  const s: any = await issueSession(c, u, "email", `Device ${marker}`)
  await ac.createPushDevices({ user_id: u, token: `tok${marker}`, enabled: true })
  await ac.createAppNotifications({ user_id: u, type: "general", title: `Hello ${marker}`, body: "body" })
  await ac.createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, tenant_id: tid, role: "viewer", status: "accepted", expires_at: new Date(Date.now() + 1e9), invited_by: co, accepted_by: u, accepted_at: new Date() })
  await ac.createVendorApplications({ applicant_user_id: u, applicant_email: email, kind: "own_store", business_name: "Synthetic Biz", phone: `+973${marker}`, status: "pending" })
  await (c.resolve(ONBOARDING_MODULE) as any).createOnboardingApplications({ user_id: u, status: "provisioned", tenant_id: tid, data: { personal: { first_name: `First${marker}` }, business: { name: "Synthetic Biz" } } })
  await (c.resolve(ONBOARDING_MODULE) as any).createRegistrationInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, phone_e164: `+973${marker}`, expires_at: new Date(Date.now() + 1e9), created_by: co, used_by: u, status: "used" })
  const hd = c.resolve(HELPDESK_MODULE) as any
  const conv = await hd.createHelpdeskConversations({ kind: "business_sedra", tenant_id: tid, subject: "Synthetic", category: "general", created_by_type: "person", created_by_id: u, last_message_at: new Date() })
  await hd.createHelpdeskReadStates({ conversation_id: conv.id, user_id: u, read_at: new Date() })
  await hd.createHelpdeskMessages({ conversation_id: conv.id, tenant_id: tid, sender_party: "business", sender_type: "person", sender_id: u, sender_name: `Sender ${marker}`, text: "synthetic text" })
  await (c.resolve(WEBSITE_MODULE) as any).createThemeFavourites({ tenant_id: tid, user_id: u, theme_id: "theme_x" })
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE) as any
  // Production key format of the replay cache: `<actor type>:<id>`.
  await gov.createIdempotencyRecords({ actor_id: `user:${u}`, key: `k${marker}`, capability: "me.profile.update", request_hash: "h", response: { ok: true, contact_phone: `+97300${marker}` } })
  // Kept rows referencing the person by opaque id.
  const [order] = await (c.resolve(Modules.ORDER) as any).createOrders([{ email: `${other}.buyer@example.test`, currency_code: "bhd", status: "pending", items: [{ title: "Item", quantity: 1, unit_price: 5 }] }])
  const pr = await (c.resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords({ tenant_id: tid, target_type: "order", target_id: order.id, kind: "payment", method: "cash", amount: 5, currency_code: "bhd", received_at: new Date(), recorded_by: u })
  const audit = await gov.createAuditLogs({ actor_type: "user", actor_id: u, tenant_id: tid, capability: "orders.create", action_class: "write", status: "success", channel: "app", input_redacted: {}, result_summary: {}, duration_ms: 1 })
  const appr = await gov.createApprovalRequests({ tenant_id: tid, capability: "payments.refund", input: { amount: 1 }, requested_by_type: "user", requested_by_id: u, expires_at: new Date(Date.now() + 1e9) })
  const ob = await (c.resolve(ERP_MODULE) as any).createErpOutboxEvents({ event_id: `ord_${order.id}:invoiced:${crypto.randomBytes(4).toString("hex")}`, tenant_id: tid, erp_business_id: "erp_x", type: "order.invoiced", source_id: order.id, payload: { total: 5 }, actor_type: "user", actor_id: u, next_attempt_at: new Date() })
  const tracked: [string, string[]][] = [["order", [order.id]], ["foulad_payment_record", [pr.id]], ["foulad_audit_log", [audit.id]], ["foulad_approval_request", [appr.id]], ["foulad_erp_outbox", [ob.id]]]
  return { u, email, session: { access: s.access_token as string, refresh: s.refresh_token as string }, customerId: cu.id as string, tracked }
}
