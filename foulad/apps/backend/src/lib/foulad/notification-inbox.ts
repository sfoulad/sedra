import { z } from "zod"
import { FouladError } from "./errors"
import { SPECIALIST_KEYS } from "./office"
import { senderFrom, targetOf } from "./notification-meta"
import { TEST_TENANTS_SQL } from "./qa-visibility"
import { officeSettingsOf } from "./specialist-identity"

/**
 * The signed-in person's notification inbox (docs/notifications.md). Every query is filtered by the caller's own
 * user_id first: ids or filters naming another person's notifications match nothing.
 */

type C = { resolve: (k: string) => any }

/** Group filters: tenant_id ("account" or null = account-level), specialist ("general" = Sedra's own), before. */
const FilterFields = {
  tenant_id: z.string().min(1).max(100).nullable().optional(),
  specialist: z.enum([...SPECIALIST_KEYS, "general"] as [string, ...string[]]).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
}

export const MarkBody = z
  .object({ ids: z.array(z.string().min(1).max(100)).max(200).optional(), all: z.boolean().optional(), ...FilterFields })
  .strict()
  .refine((b) => b.all || b.ids?.length || b.tenant_id !== undefined || b.specialist || b.before, { message: "ids, all or a filter (tenant_id, specialist, before) is required" })

function groupFilters(base: Record<string, any>, f: { tenant_id?: string | null; specialist?: string; before?: string }) {
  const out = { ...base }
  if (f.tenant_id !== undefined) out.tenant_id = f.tenant_id === null || f.tenant_id === "account" ? null : f.tenant_id
  if (f.specialist) out.specialist = f.specialist === "general" ? null : f.specialist
  if (f.before) out.created_at = { $lt: new Date(f.before) }
  return out
}

/**
 * The single UPDATE behind mark read / unread: `WHERE user_id = ? AND deleted_at IS NULL AND <read state> AND <ids>
 * AND <filters>`. The caller's user_id is always the first condition; nothing in the body can widen it.
 */
export function markQuery(knex: any, userId: string, b: z.infer<typeof MarkBody>, read: boolean, now = new Date(), visible?: { sql: string; bindings: any[] }) {
  if (!userId) throw new FouladError("unauthenticated", "Sign in required")
  const q = knex("foulad_app_notification").where("user_id", userId).whereNull("deleted_at")
  if (visible) q.whereRaw(visible.sql, visible.bindings)
  if (read) q.whereNull("read_at")
  else q.whereNotNull("read_at")
  if (b.ids?.length) q.whereIn("id", b.ids)
  if (b.tenant_id !== undefined) {
    if (b.tenant_id === null || b.tenant_id === "account") q.whereNull("tenant_id")
    else q.where("tenant_id", b.tenant_id)
  }
  if (b.specialist) {
    if (b.specialist === "general") q.whereNull("specialist")
    else q.where("specialist", b.specialist)
  }
  if (b.before) q.where("created_at", "<", new Date(b.before))
  return q.update({ read_at: read ? now : null, updated_at: now })
}

export const ArchiveBody = z
  .object({ ids: z.array(z.string().min(1).max(100)).max(200).optional(), all: z.boolean().optional(), include_action_required: z.boolean().optional(), ...FilterFields })
  .strict()
  .refine((b) => b.all || b.ids?.length || b.tenant_id !== undefined || b.specialist || b.before, { message: "ids, all or a filter (tenant_id, specialist, before) is required" })

/**
 * Archives (soft-deletes) the caller's own inbox items: `WHERE user_id = ? AND deleted_at IS NULL AND <ids> AND
 * <filters>`, the caller's user_id always first. Unresolved action-required items (approvals waiting on a decision)
 * are skipped unless `include_action_required` is set, so a bulk archive never hides a pending decision. Archived rows
 * leave the list, the unread count and the summary; nothing else about the notification or its subject changes.
 */
export function archiveQuery(knex: any, userId: string, b: z.infer<typeof ArchiveBody>, now = new Date(), visible?: { sql: string; bindings: any[] }) {
  if (!userId) throw new FouladError("unauthenticated", "Sign in required")
  const q = knex("foulad_app_notification").where("user_id", userId).whereNull("deleted_at")
  if (visible) q.whereRaw(visible.sql, visible.bindings)
  if (b.ids?.length) q.whereIn("id", b.ids)
  if (b.tenant_id !== undefined) {
    if (b.tenant_id === null || b.tenant_id === "account") q.whereNull("tenant_id")
    else q.where("tenant_id", b.tenant_id)
  }
  if (b.specialist) {
    if (b.specialist === "general") q.whereNull("specialist")
    else q.where("specialist", b.specialist)
  }
  if (b.before) q.where("created_at", "<", new Date(b.before))
  if (!b.include_action_required) q.whereNot((w: any) => w.where("requires_action", true).whereNull("action_resolved_at"))
  return q.update({ deleted_at: now, updated_at: now })
}

/** Archives the caller's own notifications by ids and/or filters. Returns the count archived. */
export async function archiveNotifications(c: C, userId: string, b: z.infer<typeof ArchiveBody>, visible?: { sql: string; bindings: any[] }) {
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const changed = await archiveQuery(c.resolve(ContainerRegistrationKeys.PG_CONNECTION), userId, b, new Date(), visible)
  return Number(changed) || 0
}

/** Marks the caller's notifications read or unread by ids and/or filters (intersection). Returns the count changed. */
export async function markNotifications(c: C, userId: string, b: z.infer<typeof MarkBody>, read: boolean, visible?: { sql: string; bindings: any[] }) {
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const changed = await markQuery(c.resolve(ContainerRegistrationKeys.PG_CONNECTION), userId, b, read, new Date(), visible)
  return Number(changed) || 0
}

const ListQuery = z.object({
  unread: z.string().optional(),
  requires_action: z.string().optional(),
  ...FilterFields,
  tenant_id: z.string().min(1).max(100).optional(),
}).passthrough()

/** List filters for GET /notifications (unread, requires_action, tenant_id, specialist), always the caller's own. */
export function listFilters(userId: string, q: Record<string, any>) {
  const p = ListQuery.safeParse(q ?? {})
  if (!p.success) throw new FouladError("invalid_input", "Invalid request", z.treeifyError(p.error))
  const f: any = groupFilters({}, { tenant_id: p.data.tenant_id, specialist: p.data.specialist })
  if (p.data.unread === "1") f.read_at = null
  if (p.data.requires_action === "1") { f.requires_action = true; f.action_resolved_at = null }
  f.user_id = userId
  return f
}

/** One inbox item as the app sees it. Older rows (before CORE-105) get sender and target computed on read. */
export async function inboxItems(c: C, rows: any[]) {
  const offices = new Map<string, Promise<any>>()
  const officeOf = (t: string) => {
    if (!offices.has(t)) offices.set(t, officeSettingsOf(c, t).then((r) => r.office, () => ({})))
    return offices.get(t)!
  }
  return Promise.all(rows.map(async (n: any) => {
    const raw = (n.data ?? {}) as Record<string, any>
    const { display_name: _flat, ...rest } = raw
    const specialist = n.specialist ?? (typeof raw.specialist === "string" ? raw.specialist : null)
    const data: Record<string, any> = { ...rest }
    if (!data.sender) data.sender = senderFrom(specialist, n.tenant_id, n.tenant_id && specialist ? await officeOf(n.tenant_id) : undefined)
    if (!data.target) data.target = targetOf({ type: n.type, ...raw })
    return compatItem({
      id: n.id, type: n.type, title: n.title, body: n.body, data, tenant_id: n.tenant_id ?? null, created_at: n.created_at, read_at: n.read_at,
      specialist,
      severity: n.severity ?? "info",
      requires_action: !!n.requires_action && !n.action_resolved_at,
      action_resolved_at: n.action_resolved_at ?? null,
      target: data.target,
      ...("origin" in n ? { origin: n.origin } : {}),
    })
  }))
}

/**
 * Sedra-Apple compatibility guard (Builds 12 and 13 decode `specialist: String?` and `origin: String?`; any other JSON
 * type fails the whole /notifications page). Top-level `specialist` is a known key or null; `origin`, when present, is
 * a string or null. Anything else is dropped (null).
 */
export function compatItem<T extends Record<string, any>>(item: T): T {
  const out: any = { ...item }
  out.specialist = typeof out.specialist === "string" && (SPECIALIST_KEYS as string[]).includes(out.specialist) ? out.specialist : null
  if ("origin" in out && out.origin !== null && typeof out.origin !== "string") out.origin = null
  return out
}

/**
 * The one definition of a notification's specialist for every view: the stored `specialist` column when it is a known
 * key, otherwise "general" (null). The list's `specialist=` filter, its `unread_count`, mark/archive by specialist and
 * this summary all read the column, so they always agree. Older rows that carried the key only in data.specialist, or
 * an unknown value in the column, are normalised once by normalizeNotificationSpecialists (deploy script).
 */
const KEYS_SQL = (SPECIALIST_KEYS as string[]).map((k) => `'${k}'`).join(", ")
export const SPECIALIST_SQL = `(case when specialist in (${KEYS_SQL}) then specialist end)`

/** Idempotent: copies a known data.specialist into an empty column and clears unknown column values. Returns row counts. */
export async function normalizeNotificationSpecialists(pg: any): Promise<{ filled: number; cleared: number }> {
  const filled = await pg.raw(`update foulad_app_notification set specialist = data->>'specialist'
     where specialist is null and data->>'specialist' in (${KEYS_SQL})`)
  const cleared = await pg.raw(`update foulad_app_notification set specialist = null
     where specialist is not null and specialist not in (${KEYS_SQL})`)
  return { filled: filled?.rowCount ?? 0, cleared: cleared?.rowCount ?? 0 }
}

/**
 * The summary query. The caller's user_id is always bound first. `tenantId` (optional) scopes to one business exactly as
 * the list's `tenant_id` filter does: "account" selects account-level rows, any other id matches only that tenant, so an
 * unknown or foreign id matches none of the caller's rows and yields empty totals. Test businesses stay hidden (`hideTest`).
 */
export function summarySql(userId: string, groupBy: "specialist" | "tenant", o: { hideTest?: boolean; tenantId?: string; visible?: { sql: string; bindings: any[] } } = {}) {
  const col = groupBy === "specialist" ? SPECIALIST_SQL : `tenant_id`
  const params: any[] = [userId]
  let scope = ""
  if (o.tenantId !== undefined) {
    if (o.tenantId === "account") scope = " and tenant_id is null"
    else { scope = " and tenant_id = ?"; params.push(o.tenantId) }
  }
  const sql = `select ${col} as grp,
            count(*) filter (where read_at is null)::int as unread,
            count(*) filter (where requires_action and action_resolved_at is null)::int as requires_action
       from foulad_app_notification
      where deleted_at is null and user_id = ? and (read_at is null or (requires_action and action_resolved_at is null))${scope}${o.hideTest ? ` and (tenant_id is null or tenant_id not in (${TEST_TENANTS_SQL}))` : ""}${o.visible ? ` and ${o.visible.sql}` : ""}
      group by 1`
  if (o.visible) params.push(...o.visible.bindings)
  return { sql, params }
}

/** Optional `tenant_id` of the summary request (same shape as the list's). */
export function summaryTenantOf(q: Record<string, any>): string | undefined {
  const p = z.string().min(1).max(100).optional().safeParse(q?.tenant_id)
  if (!p.success) throw new FouladError("invalid_input", "tenant_id must be a non-empty string")
  return p.data
}

/**
 * Unread and requires_action counts per group (specialist or tenant) for the caller only. One grouped query over the
 * caller's unread or action-required rows (index user_id, read_at).
 */
export async function inboxSummary(c: C, userId: string, groupBy: "specialist" | "tenant", o: { hideTest?: boolean; tenantId?: string; visible?: { sql: string; bindings: any[] } } = {}) {
  if (!userId) throw new FouladError("unauthenticated", "Sign in required")
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const { sql, params } = summarySql(userId, groupBy, o)
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(sql, params)
  const groups = (rows as any[])
    .map((r) => ({
      key: groupBy === "specialist" ? (r.grp && (SPECIALIST_KEYS as string[]).includes(r.grp) ? r.grp : "general") : r.grp ?? "account",
      ...(groupBy === "tenant" ? { tenant_id: r.grp ?? null } : {}),
      unread: Number(r.unread), requires_action: Number(r.requires_action),
    }))
  // Merge rows that map to the same key (e.g. an unknown specialist folded into "general").
  const merged = new Map<string, any>()
  for (const g of groups) {
    const m = merged.get(g.key)
    if (m) { m.unread += g.unread; m.requires_action += g.requires_action } else merged.set(g.key, { ...g })
  }
  const list = [...merged.values()].sort((a, b) => b.requires_action - a.requires_action || b.unread - a.unread || String(a.key).localeCompare(String(b.key)))
  return {
    group_by: groupBy,
    groups: list,
    totals: { unread: list.reduce((s, g) => s + g.unread, 0), requires_action: list.reduce((s, g) => s + g.requires_action, 0) },
  }
}
