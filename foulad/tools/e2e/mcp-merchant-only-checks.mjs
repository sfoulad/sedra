/**
 * ADR 0015 (foulad/docs/adr/0015-mcp-merchant-only.md): Sedra MCP is a merchant-facing capability only.
 * MANDATORY end-to-end checks MO1-MO7, run by the MCP regression suite (mcp-acceptance.mjs) after A1 and before V1:
 *
 *   import { merchantOnlyChecks } from "./mcp-merchant-only-checks.mjs"
 *   await merchantOnlyChecks({ check, skip, assert, short, rid, core, owner, ctx, TENANT, OTHER_TEST, REAL, IS_LOCAL, seededPlatformAdminToken, GW })
 *
 * Not a runner of its own. Safe for production test businesses: reads, refusals, and on the test business only one
 * credential (issued, used, revoked) and one approval request (created, then rejected). It never writes elsewhere,
 * and platform-administrator probes run only against a local stack (production has no test platform administrator).
 */
export async function merchantOnlyChecks(h) {
  const { check, skip, assert, short, rid, core, owner, ctx, TENANT, OTHER_TEST, REAL, IS_LOCAL, GW } = h
  const sessions = () => [["assistant", ctx.asSession], ["read_only", ctx.roSession]].filter(([, s]) => s)
  const RANK = { viewer: 1, operator: 2, manager: 3, owner: 4 }
  const minRoleOf = (t) => (t.description?.match(/minimum role: (viewer|operator|manager|owner)/) ?? [])[1]
  const mo = { key: null, keyId: null }

  await check("MO1", "no platform-only or administration tool is listed, described or callable over MCP", async () => {
    assert(sessions().length, "needs O2/O3 sessions")
    for (const [profile, s] of sessions()) {
      const tools = await s.list()
      const bad = tools.map((t) => t.name).filter((n) => /^(jobs_|admin_|backups_|platform_admin)/.test(n))
      assert(!bad.length, `${profile} lists ${bad.join(", ")}`)
      const r = await s.call("jobs_status", {})
      assert(r.res?.isError || r.raw?.error, `${profile}: jobs_status answered ${short(r.body ?? r.raw)}`)
      const who = await s.call("platform_whoami", {})
      assert(who.body?.data?.platform_admin === false, `${profile}: whoami platform_admin ${short(who.body)}`)
    }
  })

  await check("MO2", "no platform-wide data: businesses, comparisons and the catalog cover only the connection's business", async () => {
    const s = ctx.asSession
    assert(s, "needs O3")
    const tl = (await s.call("tenants_list", {})).body?.data ?? []
    assert(tl.length === 1 && tl[0].handle === TENANT, `tenants_list ${tl.map((t) => t.handle).join(",")}`)
    const cmp = await s.call("reports_compare_businesses", {})
    const handles = (cmp.body?.data?.businesses ?? []).map((b) => b.tenant)
    assert(handles.every((x) => x === TENANT), `compare_businesses reached ${handles.join(",")}`)
    for (const other of [OTHER_TEST, REAL]) assert(!short(cmp.body, 100000).includes(`"${other}"`), `compare_businesses mentions ${other}`)
  })

  await check("MO3", "connection credentials never reach the Sedra app API or any administration route", async () => {
    // A real merchant credential for the test business (owner by membership), used only here and revoked at once.
    const iss = await owner.api("POST", `/sedra/app/businesses/${TENANT}/api-clients`, { name: `MCP merchant-only ${rid()}`, kind: "ai_assistant", preset: "operator", role: "manager", expires_in_days: 1 })
    assert(iss.status === 200 && /^sdr_ai_/.test(iss.json?.token ?? ""), `issue ${iss.status} ${short(iss.json)}`)
    mo.key = iss.json.token; mo.keyId = iss.json.api_client.id
    for (const p of ["/sedra/app/admin/overview", "/sedra/app/admin/tenants", "/sedra/app/admin/finance", "/sedra/app/admin/customers", "/sedra/app/admin/analytics", "/sedra/app/admin/mcp", "/sedra/app/me"]) {
      const r = await core("GET", p, { token: mo.key })
      assert(r.status === 403 || r.status === 401, `${p} with a connection credential: ${r.status}`)
    }
    for (const p of ["/admin/foulad/tenants", "/admin/foulad/overview", "/admin/stores"]) {
      const r = await core("GET", p, { token: mo.key })
      assert(r.status === 401 || r.status === 403, `${p} with a connection credential: ${r.status}`)
    }
    // The catalog Core gives this credential never describes a platform-only capability.
    const cat = await core("GET", "/sedra/agent/capabilities", { token: mo.key })
    assert(cat.status === 200 && !cat.json.capabilities.some((c) => c.platform_only), "catalog describes platform-only capabilities")
    assert(!cat.json.capabilities.some((c) => c.human_only && c.usable), "people-only capabilities marked usable")
    const jobs = await core("POST", "/sedra/agent/invoke/jobs.status", { token: mo.key, body: { input: {} } })
    assert(jobs.status === 403, `jobs.status with a connection credential: ${jobs.status}`)
  })

  await check("MO4", "business switching stays inside the grant: select_business and tenant arguments cannot leave it", async () => {
    const s = ctx.asSession
    assert(s, "needs O3")
    for (const other of [OTHER_TEST, REAL, `no-such-${rid()}`]) {
      const sel = await s.call("select_business", { tenant: other })
      assert(sel.res?.isError && /tenant_forbidden|not_a_member/.test(short(sel.body, 400)), `select_business ${other}: ${short(sel.body)}`)
      const cur = await s.call("current_business", {})
      assert(cur.body?.data?.tenant !== other, `current_business switched to ${other}`)
    }
    const back = await s.call("select_business", { tenant: TENANT })
    assert(back.body?.data?.selected === TENANT, `select_business ${TENANT}: ${short(back.body)}`)
    if (mo.key) {
      const r = await core("POST", "/sedra/agent/invoke/tenant.config.get", { token: mo.key, body: { tenant: OTHER_TEST, input: {} } })
      assert(r.status === 403 && r.json?.error?.code === "tenant_forbidden", `credential on ${OTHER_TEST}: ${r.status}`)
    }
  })

  await check("MO5", "roles: no tool above the connection's role is listed; above-role calls are refused at Core", async () => {
    const role = { assistant: "manager", read_only: "viewer" }
    for (const [profile, s] of sessions()) {
      const tools = await s.list()
      const unparsed = tools.filter((t) => !["select_business", "current_business"].includes(t.name) && !minRoleOf(t)).map((t) => t.name)
      assert(!unparsed.length, `${profile}: minimum role not stated for ${unparsed.slice(0, 10).join(", ")}`)
      const above = tools.filter((t) => minRoleOf(t) && RANK[minRoleOf(t)] > RANK[role[profile]]).map((t) => t.name)
      assert(!above.length, `${profile} (${role[profile]}) lists ${above.join(", ")}`)
    }
    const owners = await ctx.asSession.call("domains_add", { tenant: TENANT, hostname: `mo-${rid()}.example.com`, idempotency_key: `mo-${rid()}`, dry_run: true })
    assert(owners.res?.isError && /tenant_forbidden|role/.test(short(owners.body ?? owners.text, 400)), `owner-only tool as manager: ${short(owners.body ?? owners.text)}`)
    if (ctx.roSession) {
      const w = await ctx.roSession.call("website_preview_link", { tenant: TENANT, idempotency_key: `mo-${rid()}` })
      assert(w.res?.isError, `viewer created a preview link: ${short(w.body)}`)
    }
  })

  await check("MO6", "approvals stay at Core: a sensitive call only requests; the credential can never decide it", async () => {
    if (!mo.key) throw skip("needs MO3's credential")
    const pub = await core("POST", "/sedra/agent/invoke/website.publish", { token: mo.key, body: { tenant: TENANT, input: {}, idempotency_key: `mo-pub-${rid()}`, reason: "ADR 0015 check: must stay pending" } })
    assert(pub.status === 202 && pub.json?.status === "pending_approval" && pub.json.approval_id, `publish ${pub.status} ${short(pub.json)}`)
    ctx.approvals.push(pub.json.approval_id)
    for (const p of [`/sedra/app/approvals/${pub.json.approval_id}/decide`, `/admin/foulad/approvals/${pub.json.approval_id}/decide`]) {
      const d = await core("POST", p, { token: mo.key, body: { decision: "approve" } })
      assert(d.status === 401 || d.status === 403, `${p} with the credential: ${d.status}`)
    }
    const rj = await owner.api("POST", `/sedra/app/approvals/${pub.json.approval_id}/decide`, { decision: "reject" })
    assert(rj.status === 200 && rj.json?.status === "rejected", `owner rejects ${rj.status}`)
    ctx.approvals = ctx.approvals.filter((x) => x !== pub.json.approval_id)
  })

  await check("MO7", "a platform administrator gets no MCP access beyond their own memberships (local only)", async () => {
    if (!IS_LOCAL) throw skip("production has no test platform administrator; the QA identity is an ordinary merchant there")
    const admin = await h.seededPlatformAdminToken?.()
    if (!admin) throw skip("no seeded platform administrator session (SECRETS)")
    // Merchant View lists real memberships only (the platform view lists every business with role "owner").
    const me = (await core("GET", "/sedra/app/me", { token: admin, headers: { "x-sedra-context": "merchant" } })).json
    const own = new Set((me?.businesses ?? []).filter((b) => b.role === "owner").map((b) => b.handle))
    const opts = await core("GET", "/sedra/app/ai/authorization-options?client_name=Regression", { token: admin })
    const offered = (opts.json?.businesses ?? []).map((b) => b.handle)
    const outside = offered.filter((x) => !(me?.businesses ?? []).some((b) => b.handle === x))
    assert(!outside.length, `consent offers businesses outside the admin's memberships: ${outside.join(",")}`)
    // A fresh test business provisioned from the administration console has no members, so the administrator is
    // certainly not a member of it. Membership is read in Merchant View: the platform view of /me lists every business.
    // One reused fixture business (created on first run, then reused: nothing accumulates).
    const target = "qa-adr15-nonmember"
    const made = await core("POST", "/sedra/app/admin/tenants", { token: admin, body: { handle: target, name: "QA ADR 0015 non-member business", test_business: true } })
    assert((made.status === 200 && made.json?.tenant?.is_test_business === true) || made.status === 409, `fixture business ${made.status} ${short(made.json)}`)
    void own
    const meNow = (await core("GET", "/sedra/app/me", { token: admin, headers: { "x-sedra-context": "merchant" } })).json
    assert(Array.isArray(meNow?.businesses) && !meNow.businesses.some((b) => b.handle === target), "the administrator must not be a member of the fixture business")
    const again = await core("GET", "/sedra/app/ai/authorization-options?client_name=Regression", { token: admin })
    assert(!(again.json?.businesses ?? []).some((b) => b.handle === target), "consent offers the fixture business to a non-member administrator")
    const az = await core("POST", "/sedra/app/ai/authorizations", { token: admin, body: { tenant: target, access: "read_only", client: { name: "ADR 0015 check" } } })
    assert(az.status === 403, `admin authorized an assistant for ${target}: ${az.status}`)
    const cc = await core("POST", `/sedra/app/businesses/${target}/ai/connections`, { token: admin, body: { access: "read_only", expires_in_days: 1 } })
    assert(cc.status === 403, `admin created a connect code for ${target}: ${cc.status}`)
    const key = await core("POST", `/sedra/app/businesses/${target}/api-clients`, { token: admin, body: { name: "ADR 0015 check", preset: "read_only", role: "viewer", expires_in_days: 1 } })
    assert(key.status === 403, `admin issued a merchant credential for ${target}: ${key.status}`)
    // A console-issued key is pending until the business's owner approves it: refused on the Agent API and over MCP,
    // and the administrator cannot approve it (ADR 0015).
    const cons = await core("POST", "/sedra/app/admin/api-clients", { token: admin, body: { name: "ADR 0015 console check", kind: "ai_assistant", purpose: "MO7: pending until owner approval", preset: "read_only", tenants: [{ tenant: target, role: "viewer" }], expires_in_days: 1 } })
    assert(cons.status === 200 && cons.json?.api_client?.status === "pending_activation", `console issuance ${cons.status} ${short(cons.json)}`)
    try {
      const agent = await core("POST", "/sedra/agent/invoke/tenants.list", { token: cons.json.token, body: { input: {} } })
      assert(agent.status === 401, `pending key on the Agent API: ${agent.status}`)
      const mcp = await fetch(GW + "/", { method: "POST", headers: { authorization: `Bearer ${cons.json.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mo7", version: "1" } } }) })
      assert(mcp.status === 401, `pending key over MCP: ${mcp.status}`)
      const self = await core("POST", `/sedra/app/businesses/${target}/api-clients/${cons.json.api_client.id}/approve`, { token: admin, body: {} })
      assert(self.status === 403, `administrator approved a console key: ${self.status}`)
    } finally {
      await core("POST", `/sedra/app/admin/api-clients/${cons.json.api_client.id}/revoke`, { token: admin, body: {} }).catch(() => null)
    }
    return `refused on ${target}`
  })

  // Cleanup: the credential issued in MO3.
  if (mo.keyId) await owner.api("POST", `/sedra/app/businesses/${TENANT}/api-clients/${mo.keyId}/revoke`, {}).catch(() => null)
  void GW
}
