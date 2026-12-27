/** Named SQL probes for expected_db.mode "records". Each returns an object whose keys the scenario compares as strings. */
import { lit } from "./verify.mjs"

const sub = (s, vars) => String(s).replace(/\{\{([a-z0-9_.]+)\}\}/gi, (m, k) => (vars && k in vars ? String(vars[k]) : m))
const one = (db, sql) => db.rows(sql)[0] ?? []

export const CHECKS = {
  product_by_handle: (db, a) => { const [count, title, status] = one(db, `select count(*), coalesce(min(title),''), coalesce(min(status::text),'') from product where handle=${lit(a.handle)} and deleted_at is null`); return { count, title, status } },
  product_by_id: (db, a) => { const [count, title] = one(db, `select count(*), coalesce(min(title),'') from product where id=${lit(a.id)} and deleted_at is null`); return { count, title } },
  variant_by_sku: (db, a) => ({ count: one(db, `select count(*) from product_variant where sku=${lit(a.sku)} and deleted_at is null`)[0] }),
  category_by_handle: (db, a) => ({ count: one(db, `select count(*) from product_category where handle=${lit(a.handle)} and deleted_at is null`)[0] }),
  promotion_by_code: (db, a) => ({ count: one(db, `select count(*) from promotion where code=${lit(a.code)} and deleted_at is null`)[0] }),
  inventory_level: (db, a) => ({ stocked_quantity: one(db, `select coalesce(sum(il.stocked_quantity),0) from inventory_level il join inventory_item ii on ii.id=il.inventory_item_id where ii.sku=${lit(a.sku)} and il.deleted_at is null`)[0] }),
  payment_records: (db, a, c) => {
    const now = Number(one(db, `select count(*) from foulad_payment_record where tenant_id=${lit(c.tenantId)} and target_id=${lit(a.order_id)} and deleted_at is null`)[0])
    return { count: now, count_delta: now - Number(c.before?.payment_counts?.[a.order_id] ?? 0) }
  },
  payment_record: (db, a) => { const [rev] = one(db, `select coalesce(reversed_by_id,'') from foulad_payment_record where id=${lit(a.id)} and deleted_at is null`); return { reversed: rev ? "true" : "false" } },
  approval: (db, a, c) => { const hit = c.approvals.filter((x) => x.capability === a.capability).slice(-1)[0]; const n = c.approvals.filter((x) => x.capability === a.capability).length - c.beforeApprovals.filter((x) => x.capability === a.capability).length; return { count: n, status: hit?.status ?? "", decided_by: hit?.decided_by ? "human" : "" } },
}

export function runCheck(db, name, args, ctx) {
  const f = CHECKS[name]
  if (!f) throw new Error(`unknown database check ${name}`)
  const resolved = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, sub(v, ctx.vars)]))
  const out = f(db, resolved, ctx)
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v]))
}
