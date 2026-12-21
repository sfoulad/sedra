/**
 * Shared suite hygiene: an automated suite must not leave pending approvals behind (a platform administrator opening
 * Approvals once saw ~150 of them). Every suite that can open approvals takes a snapshot at the start and calls
 * cleanup() at the end: it rejects, as the signed-in QA owner (or developer session), every pending approval on a TEST
 * business that appeared during the run (plus any id passed to track()), with a reason. Rejecting keeps the audit trail.
 *
 * Safety: only businesses the token's /me reports with is_test_business are touched; a real business is never rejected
 * from here. Best-effort: it never throws and never fails a suite; it prints counts only (no tokens, no secrets).
 * Core also expires pending test-business approvals after 2 hours (jobs/expire-test-approvals.ts) as defence in depth.
 */
const rid = () => Math.random().toString(36).slice(2, 8)

export function approvalCleanup({ base, token, suite = "suite" }) {
  const root = String(base).replace(/\/$/, "")
  const baseline = new Set()
  const tracked = new Set()
  let testTenants = null

  async function call(method, path, body) {
    for (let i = 0; i < 6; i++) {
      const r = await fetch(root + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined })
      const json = await r.json().catch(() => null)
      if (r.status === 429 && i < 5) { await new Promise((res) => setTimeout(res, Math.min(30_000, (json?.error?.details?.retry_after_ms ?? 5_000) + 300))); continue }
      return { status: r.status, json }
    }
    return { status: 0, json: null }
  }
  async function testTenantIds() {
    if (testTenants) return testTenants
    const me = await call("GET", "/sedra/app/me")
    testTenants = new Set((me.json?.businesses ?? []).filter((b) => b.is_test_business === true).map((b) => b.tenant_id))
    return testTenants
  }
  /** Pending approvals on test businesses visible to this token (all pages). */
  async function pendingOnTestBusinesses() {
    const tests = await testTenantIds()
    const out = []
    // A person with several businesses must name one (the API answers business_context_required with an empty list otherwise),
    // so the pending list is read per test business.
    for (const tenant of tests) {
      let cursor = null
      for (let page = 0; page < 50; page++) {
        const r = await call("GET", `/sedra/app/approvals?status=pending&limit=100&tenant=${encodeURIComponent(tenant)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
        if (r.status !== 200) break
        for (const a of r.json?.approvals ?? []) if (tests.has(a.tenant_id) && !out.some((x) => x.id === a.id)) out.push(a)
        cursor = r.json?.next_cursor ?? null
        if (!cursor) break
      }
    }
    return out
  }

  return {
    /** Record what is already pending, so cleanup() closes only this run's approvals. Call once before the first check. */
    async snapshot() {
      try { for (const a of await pendingOnTestBusinesses()) baseline.add(a.id) } catch { /* best-effort */ }
    },
    /** An approval id this run created (optional; the snapshot diff already covers it). */
    track(id) { if (typeof id === "string" && id) tracked.add(id) },
    /** Rejects this run's still-pending approvals on test businesses. Returns { rejected, failed }. */
    async cleanup() {
      let rejected = 0, failed = 0
      try {
        const mine = (await pendingOnTestBusinesses()).filter((a) => a.can_decide && (!baseline.has(a.id) || tracked.has(a.id)))
        for (const a of mine) {
          const d = await call("POST", `/sedra/app/approvals/${a.id}/decide`, { decision: "reject", reason: `Automated suite "${suite}" left this request pending; closed by the suite cleanup (audit preserved). ${rid()}` })
          if (d.json?.status === "rejected") rejected++
          else failed++
        }
      } catch { /* best-effort */ }
      console.log(`approval cleanup (${suite}): ${rejected} rejected${failed ? `, ${failed} not rejected` : ""}`)
      return { rejected, failed }
    },
  }
}
