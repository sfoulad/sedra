import fs from "fs"
import path from "path"

/**
 * Every code path that seats a PERSON (actor_type "user") in a business must refuse an account whose deletion has started
 * (docs/account-deletion.md). Paths that guard inline are listed here; any other `createTenantMembers` for a user must go
 * through createUserSeat (tenant-owner-lock.ts). Offline scripts and migrations are not request paths.
 */
const ROOT = path.resolve(__dirname, "../../..")
const GUARDED_INLINE = new Set(["lib/foulad/app-auth.ts", "api/foulad/app/admin/users/[id]/memberships/route.ts", "lib/foulad/tenant-owner-lock.ts"])

function walk(dir: string, out: string[] = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!["__tests__", "scripts", "migration-scripts", "migrations", "node_modules"].includes(e.name)) walk(p, out) }
    else if (p.endsWith(".ts")) out.push(p)
  }
  return out
}

describe("user seat writers", () => {
  it("only the guarded paths create a user membership", () => {
    const offenders: string[] = []
    for (const f of walk(ROOT)) {
      const rel = path.relative(ROOT, f)
      const src = fs.readFileSync(f, "utf8")
      const calls = src.match(/createTenantMembers\([^)]*actor_type:\s*"user"[^)]*\)/g) ?? []
      if (calls.length && !GUARDED_INLINE.has(rel)) offenders.push(rel)
      if (GUARDED_INLINE.has(rel) && calls.length) expect(src).toContain("assertAccountActive")
    }
    expect(offenders).toEqual([])
  })
})
