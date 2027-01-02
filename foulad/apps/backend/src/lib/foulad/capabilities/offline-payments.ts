import { z } from "zod"
import { writeTenantSettingKeys } from "../tenant-settings"
import { Modules } from "@medusajs/framework/utils"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { hasRole } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import {
  OFFLINE_METHOD_IDS, assertAmount, attachReceipt, balanceOf, balanceView, confirmPayment, listRecords, offlineMethodsView, recordPayment, recordRefund,
  recordsView, reversePayment, setOfflineMethods,
} from "../offline-payments"
import { EXTERNAL_PROVIDERS, confirmExternalRefund, recordExternalRefund } from "../external-refunds"
import { PERMISSION_KEYS, memberPermissions, permissionCatalog, withOverride } from "../permissions"

/**
 * Offline payments for orders and reservations (and later POS). People only: AI and integration credentials
 * can read the ledger but never record, reverse or confirm money. Who may record is a business permission
 * (default managers and owners; owners grant or withdraw it per team member with team.permissions.set).
 */
const Method = z.enum(OFFLINE_METHOD_IDS as [string, ...string[]])
const Target = z.object({ type: z.enum(["order", "booking"]), id: z.string().min(3).max(64) }).strict()
const Attachment = z.object({ data_base64: z.string().min(8).max(2_900_000), filename: z.string().max(120).optional() }).strict()
const targetOf = (i: any) => i.target ?? (i.order_id ? { type: "order", id: i.order_id } : i.booking_id ? { type: "booking", id: i.booking_id } : null)
const withTarget = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ target: Target.optional(), order_id: z.string().max(64).optional(), booking_id: z.string().max(64).optional(), ...shape }).strict()
    .refine((i: any) => [i.target, i.order_id, i.booking_id].filter(Boolean).length === 1, "Give exactly one of target, order_id or booking_id")

defineCapability({
  name: "payments.record",
  title: "Record an offline payment",
  description: "Records money received outside an online gateway (cash on delivery, cash at pickup, bank transfer, card terminal, cash in store) against an order or reservation. Full or partial, never more than the outstanding balance. Creates a real capture on the order, so paid and outstanding amounts and reports follow the money recorded. Duplicates are refused (same reference, or the same amount and method within 10 minutes unless allow_duplicate). AI assistants can only PROPOSE it: the call creates an approval request and nothing is recorded until an authorized person approves it in the Sedra app (recorded under that person's name).",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.record", tenantScoped: true, humanApproval: true,
  input: withTarget({
    amount: z.number().positive().max(10_000_000),
    method: Method,
    reference: z.string().trim().max(120).optional(),
    received_at: z.string().datetime({ offset: true }).optional(),
    note: z.string().trim().max(500).optional(),
    attachment: Attachment.optional(),
    allow_duplicate: z.boolean().optional(),
  }),
  preview: async (ctx, i) => {
    const raw = await balanceOf(ctx, targetOf(i))
    assertAmount(i.amount, raw.currency_code) // the same precision check the handler makes, so a dry run fails the same way
    const b = balanceView(raw)
    return { will_record: { amount: i.amount, method: i.method, reference: i.reference ?? null }, balance: b, exceeds_outstanding: i.amount - b.outstanding > 0.0005 }
  },
  handler: async (ctx, i) => recordPayment(ctx, { ...i, target: targetOf(i), method: i.method as any, idempotency_key: ctx.idempotencyKey ?? null }),
})

defineCapability({
  name: "payments.refund_record",
  title: "Record an offline refund",
  description: "Records money given back to a customer outside an online gateway (for example cash returned). Only money that was recorded offline for the order can be refunded this way; gateway payments are refunded with orders.refund. A reason (note) is required. People only.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.refund_record", tenantScoped: true, humanApproval: true,
  input: withTarget({
    amount: z.number().positive().max(10_000_000),
    method: Method,
    reference: z.string().trim().max(120).optional(),
    received_at: z.string().datetime({ offset: true }).optional(),
    note: z.string().trim().min(3).max(500),
  }),
  preview: async (ctx, i) => {
    const raw = await balanceOf(ctx, targetOf(i))
    assertAmount(i.amount, raw.currency_code)
    return { will_refund: { amount: i.amount, method: i.method }, balance: balanceView(raw) }
  },
  handler: async (ctx, i) => recordRefund(ctx, { ...i, target: targetOf(i), method: i.method as any, idempotency_key: ctx.idempotencyKey ?? null }),
})

defineCapability({
  name: "payments.refund_record_external",
  title: "Record a refund completed at the provider",
  description: "Records a refund that was ALREADY completed outside Sedra, for example in the BENEFIT merchant portal. It never sends a refund to the provider. Needs the provider's own refund reference (unique per business: recording the same reference twice is refused) and a confirmation note (what you saw in the portal). The amount and currency are checked against the order's captured payment and the total of all refunds can never exceed it. If the provider can confirm the refund itself it is recorded at once; otherwise it stays pending reconciliation (no change to the order) until a DIFFERENT person confirms it with payments.refund_external_confirm: the person who recorded it, or who proposed it, can never confirm it. The credit note and tax treatment follow the existing refund path to accounting. AI assistants can only PROPOSE it: an authorized person approves it in the Sedra app.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.refund_record_external", tenantScoped: true, humanApproval: true,
  input: z.object({
    order_id: z.string().min(3).max(64),
    provider: z.enum(EXTERNAL_PROVIDERS),
    provider_refund_reference: z.string().trim().min(3).max(120),
    amount: z.number().positive().max(10_000_000),
    currency_code: z.string().trim().length(3),
    confirmation_note: z.string().trim().min(5).max(500),
    refunded_at: z.string().datetime({ offset: true }).optional(),
  }).strict(),
  preview: async (ctx, i) => {
    const raw = await balanceOf(ctx, { type: "order", id: i.order_id })
    assertAmount(i.amount, raw.currency_code)
    return { will_record: { provider: i.provider, provider_refund_reference: i.provider_refund_reference, amount: i.amount, currency_code: i.currency_code }, provider_is_not_contacted: true, balance: balanceView(raw) }
  },
  handler: async (ctx, i) => recordExternalRefund(ctx, i as any),
})

defineCapability({
  name: "payments.refund_external_confirm",
  title: "Confirm a refund recorded from the provider",
  description: "Confirms a pending refund recorded with payments.refund_record_external after checking it against the provider portal or statement. The refund is then recorded against the order's payment (order totals and accounting follow). It never contacts the provider. People only; default: owners. Needs independent confirmation, enforced by Sedra: the person who recorded the refund, or who proposed it (an AI proposal is recorded under the approving person), cannot confirm it (details.reason cannot_confirm_own_record); a business with no other person who can confirm gets no_independent_confirmer and must add another owner first. AI assistants and API credentials can never confirm.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.refund_external_confirm", tenantScoped: true, humanApproval: true,
  input: z.object({ record_id: z.string().min(3).max(64), confirmation_note: z.string().trim().min(5).max(500) }).strict(),
  preview: async (ctx, i) => ({ will_confirm: i.record_id, provider_is_not_contacted: true }),
  handler: async (ctx, i) => confirmExternalRefund(ctx, i.record_id, i.confirmation_note),
})

defineCapability({
  name: "payments.reverse",
  title: "Reverse a recorded payment",
  description: "Reverses a payment that was recorded by mistake. The original entry stays; a reversal entry with the reason is added and the balance is outstanding again. Reports exclude reversals from both paid and refunds. People only (default: owners).",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.reverse", tenantScoped: true, humanApproval: true,
  inputAliases: { reversal_reason: "reason" },
  input: z.object({ record_id: z.string().min(3).max(64), reason: z.string().trim().min(3).max(500) }).strict(),
  preview: async (ctx, i) => ({ will_reverse: i.record_id, reason: i.reason }),
  handler: async (ctx, i) => reversePayment(ctx, i.record_id, i.reason),
})

defineCapability({
  name: "payments.confirm",
  title: "Confirm a recorded payment",
  description: "Marks a recorded payment as checked (against the bank statement, the cash drawer or the terminal report). It does not change amounts.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.confirm", tenantScoped: true, humanApproval: true,
  input: z.object({ record_id: z.string().min(3).max(64) }).strict(),
  handler: async (ctx, i) => confirmPayment(ctx, i.record_id),
})

defineCapability({
  name: "payments.records.attach",
  title: "Attach a receipt to a recorded payment",
  description: "Adds a receipt or proof of payment (PNG, JPEG or PDF, at most 2 MB) to a recorded payment. Kept privately with the business's records.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.record", tenantScoped: true, humanOnly: true,
  input: z.object({ record_id: z.string().min(3).max(64), attachment: Attachment }).strict(),
  handler: async (ctx, i) => attachReceipt(ctx, i.record_id, i.attachment),
})

defineCapability({
  name: "payments.records.list",
  title: "Offline payment ledger",
  description: "Lists recorded offline payments, refunds and reversals of the business, newest first, filtered by order or reservation, method, kind, date (received_at) or unconfirmed. With order_id or booking_id it also returns the balance (total, paid, outstanding, payment_state).",
  action: "read", scope: "orders:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    order_id: z.string().max(64).optional(), booking_id: z.string().max(64).optional(), method: Method.optional(), kind: z.enum(["payment", "refund", "reversal"]).optional(),
    from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(), unconfirmed: z.boolean().optional(), limit: z.number().int().min(1).max(500).optional(),
  }).strict(),
  handler: async (ctx, i) => {
    const target = i.order_id ? { type: "order" as const, id: i.order_id } : i.booking_id ? { type: "booking" as const, id: i.booking_id } : null
    const out: any = await listRecords(ctx, { ...i, target_type: target?.type, target_id: target?.id })
    if (target) out.balance = balanceView(await balanceOf(ctx, target))
    return out
  },
})

defineCapability({
  name: "payments.offline_methods.get",
  title: "Offline payment methods",
  description: "The business's offline payment methods (cash on delivery, cash at pickup, bank transfer, card terminal, cash in store): enabled, offered at website checkout, labels, customer instructions and bank details for transfers.",
  action: "read", scope: "orders:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => ({ methods: offlineMethodsView(await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)) }),
})

const Bank = z.object({
  bank_name: z.string().trim().min(2).max(80), account_name: z.string().trim().min(2).max(120), iban: z.string().trim().min(15).max(40),
  swift: z.string().trim().regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/).nullable().optional(),
  reference_instructions_en: z.string().trim().max(300).nullable().optional(), reference_instructions_ar: z.string().trim().max(300).nullable().optional(),
}).strict()
const MethodPatch = z.object({
  enabled: z.boolean().optional(), offer_at_checkout: z.boolean().optional(),
  label_en: z.string().trim().max(60).nullable().optional(), label_ar: z.string().trim().max(60).nullable().optional(),
  instructions_en: z.string().trim().max(500).nullable().optional(), instructions_ar: z.string().trim().max(500).nullable().optional(),
  bank: Bank.nullable().optional(),
}).strict()

/** People: owners only. An AI proposal is decided by an owner and runs as that owner (humanApproval). */
const assertOwnerFor = (ctx: any) => {
  if (!hasRole(ctx.actor, ctx.tenantId!, "owner")) {
    throw new FouladError("tenant_forbidden", `Not authorized for business "${ctx.tenantId}" with role >= owner`)
  }
}
/** Bank account details are never set by AI or integrations (they decide where customers send money). */
const refuseBankFromProposal = (ctx: any, i: any) => {
  const viaAi = ctx.actor.type !== "user" || !!ctx.approvedExecution
  if (viaAi && Object.values(i.methods ?? {}).some((m: any) => m && m.bank !== undefined)) {
    throw new FouladError("forbidden", "Bank account details are changed by the owner in the Sedra app", { reason: "bank_details_human_only" })
  }
}

defineCapability({
  name: "payments.offline_methods.set",
  title: "Change offline payment methods",
  description: "Turns offline payment methods (cash on delivery, cash at pickup, bank transfer, card terminal, cash in store) on or off and sets their labels and customer instructions. Only enabled methods that fit the chosen delivery option are offered at website checkout. Owners only. AI assistants and integrations can only PROPOSE a change: the call creates an approval request and nothing changes until an owner approves it in the Sedra app (it then runs as that owner). Bank transfer details are set by the owner in the Sedra app only. Online payment providers are never changed here. Supports dry_run.",
  action: "write", scope: "orders:write", minRole: "manager", tenantScoped: true, humanApproval: true,
  input: z.object({ methods: z.object(Object.fromEntries(OFFLINE_METHOD_IDS.map((m) => [m, MethodPatch.optional()]))).strict() }).strict(),
  preview: async (ctx, i) => {
    if (ctx.actor.type === "user") assertOwnerFor(ctx)
    refuseBankFromProposal(ctx, i)
    return { will_change: Object.keys(i.methods), changes: i.methods }
  },
  handler: async (ctx, i) => {
    assertOwnerFor(ctx)
    refuseBankFromProposal(ctx, i)
    return { methods: await setOfflineMethods(ctx.container, ctx.tenantId!, i.methods as any) }
  },
})

/* ---------------------------------------------------------------- team permissions */

defineCapability({
  name: "team.permissions.list",
  title: "Team permissions",
  description: "The business permissions (for example recording offline payments), their default role and each team member's effective permissions.",
  action: "read", scope: "platform:read", minRole: "manager", tenantScoped: true, humanOnly: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const c = ctx.container
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const members = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: t.id, actor_type: "user" }, { take: 500 })
    const users = members.length ? await c.resolve(Modules.USER).listUsers({ id: members.map((m: any) => m.actor_id) }) : []
    return {
      permissions: permissionCatalog(),
      members: members.filter((m: any) => !m.vendor_id).map((m: any) => {
        const u = users.find((x: any) => x.id === m.actor_id)
        return { member_id: m.id, user_id: m.actor_id, name: [u?.first_name, u?.last_name].filter(Boolean).join(" ") || null, email: u?.email ?? null, role: m.role, permissions: memberPermissions(t, m.actor_id, m.role) }
      }),
    }
  },
})

defineCapability({
  name: "team.permissions.set",
  title: "Grant or withdraw a permission",
  description: "Grants a business permission to a team member, withdraws it, or returns it to the role default (allowed: null). Owners always hold every permission. Owners only.",
  action: "write", scope: "platform:write", minRole: "owner", tenantScoped: true, humanOnly: true,
  input: z.object({ member_id: z.string().min(3).max(64), permission: z.enum(PERMISSION_KEYS as [string, ...string[]]), allowed: z.boolean().nullable() }).strict(),
  handler: async (ctx, i) => {
    const tenants = ctx.container.resolve(TENANT_MODULE)
    const t = await tenants.retrieveTenant(ctx.tenantId!)
    const [m] = await tenants.listTenantMembers({ id: i.member_id, tenant_id: t.id, actor_type: "user" }, { take: 1 })
    if (!m || m.vendor_id) throw new FouladError("not_found", "Team member not found in this business")
    if (m.role === "owner") throw new FouladError("conflict", "Owners always hold every permission", { reason: "owner_permissions_fixed" })
    const settings = await writeTenantSettingKeys(ctx.container, t.id, { permission_overrides: withOverride(t, i.permission as any, m.actor_id, i.allowed) })
    return { member_id: m.id, user_id: m.actor_id, role: m.role, permissions: memberPermissions({ ...t, settings }, m.actor_id, m.role) }
  },
})

void recordsView
