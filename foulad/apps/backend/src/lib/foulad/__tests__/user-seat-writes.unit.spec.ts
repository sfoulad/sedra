import fs from "fs"
import path from "path"

/**
 * Every code path that seats a PERSON (actor_type "user") in a business must refuse an account whose deletion has started
 * (docs/account-deletion.md). Rules, applied to every .ts file under src (scripts and migrations included):
 *  - a `createTenantMembers(...)` call (balanced parentheses, so `.map()` and multi-line forms are seen) must be provably a non-person:
 *    its text contains the literal `actor_type: "api_client"` and not `"user"`. Anything else (a constant, a variable, a user literal)
 *    is a person writer and is allowed only in the guarded files below.
 *  - raw SQL that inserts into the seat table is allowed only in the guarded files below (the deletion's own transaction does a DELETE, never an insert).
 * Offline scripts and migrations are listed by name: a new one must be added here on purpose, after checking it cannot run while a deletion is in progress.
 */
const ROOT = path.resolve(__dirname, "../../..")
const GUARDED = new Set(["lib/foulad/app-auth.ts", "api/foulad/app/admin/users/[id]/memberships/route.ts", "lib/foulad/tenant-owner-lock.ts"])
const OFFLINE = new Set([
  "scripts/seed-demo.ts", "scripts/ci-platform-admin-session.ts",
  "migration-scripts/qa-reseat-suite-owner.ts", "migration-scripts/harden-production-access.ts", "migration-scripts/erp-pool-validation-fixtures.ts",
])

function walk(dir: string, out: string[] = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!["__tests__", "node_modules"].includes(e.name)) walk(p, out) }
    else if (p.endsWith(".ts")) out.push(p)
  }
  return out
}

/** The text of every `createTenantMembers(` call, to its balanced closing parenthesis. */
export function callsOf(src: string): string[] {
  const out: string[] = []
  for (let i = src.indexOf("createTenantMembers("); i !== -1; i = src.indexOf("createTenantMembers(", i + 1)) {
    let depth = 0, j = i + "createTenantMembers".length
    for (; j < src.length; j++) {
      if (src[j] === "(") depth++
      else if (src[j] === ")" && --depth === 0) break
    }
    out.push(src.slice(i, j + 1))
  }
  return out
}

describe("user seat writers", () => {
  it("only guarded files (or provable api_client seats) create a user membership", () => {
    const offenders: string[] = []
    for (const f of walk(ROOT)) {
      const rel = path.relative(ROOT, f).split(path.sep).join("/")
      const src = fs.readFileSync(f, "utf8")
      const person = callsOf(src).filter((c) => !(/actor_type:\s*"api_client"/.test(c) && !/"user"/.test(c)))
      const rawInsert = /insert\s+into\s+"?foulad_tenant_member"?/i.test(src)
      if ((person.length || rawInsert) && !GUARDED.has(rel) && !OFFLINE.has(rel)) offenders.push(rel)
      if (GUARDED.has(rel) && (person.length || rawInsert)) expect(src).toMatch(/assertAccountActive|isAccountDeleted/)
    }
    expect(offenders).toEqual([])
  })

  it("the scanner sees .map(), constant and multi-line forms and raw inserts", () => {
    expect(callsOf('x.createTenantMembers(users.map((u) => ({ actor_type: "user", id: u })))')).toHaveLength(1)
    const c = callsOf('await t.createTenantMembers({\n  tenant_id: a,\n  actor_type: ACTOR,\n  actor_id: b })')[0]
    expect(/actor_type:\s*"api_client"/.test(c)).toBe(false)
    const ok = callsOf('t.createTenantMembers(ids.map((id) => ({ tenant_id: x, actor_type: "api_client", actor_id: id, role: "viewer" })))')[0]
    expect(/actor_type:\s*"api_client"/.test(ok) && !/"user"/.test(ok)).toBe(true)
    expect(/insert\s+into\s+"?foulad_tenant_member"?/i.test('pg.raw(`INSERT INTO foulad_tenant_member (id) values (?)`)')).toBe(true)
  })
})
