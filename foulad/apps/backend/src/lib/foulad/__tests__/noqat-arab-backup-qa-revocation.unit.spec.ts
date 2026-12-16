import planScript, {
  EXPECTED_PLAN, OWNER_EXCEPTIONS, cleanUpBusiness, decideCredential, decideInvitation, decidePerson, noqatArabBackupQaRevocation, runAndLog,
  type Bound, type CredentialFacts, type PersonFacts,
} from "../../../migration-scripts/noqat-arab-backup-qa-revocation"
import applyScript from "../../../migration-scripts/noqat-arab-backup-qa-apply"
import planRerun from "../../../scripts/noqat-arab-backup-qa-revocation-rerun"
import applyRerun from "../../../scripts/noqat-arab-backup-qa-apply-rerun"
import { hashId } from "../qa-metrics-audit"

const P = (email: string | null, o: Partial<PersonFacts> = {}): PersonFacts => ({ account_exists: true, email, flagged: false, qa_session: false, apple_or_google: false, other_real_business: false, ...o })
const issuer = (p: PersonFacts) => [{ role: "issuer" as const, person: p }]

describe("noqat / arab-backup QA revocation: decisions", () => {
  it("confirms a QA person only on a reserved email with nothing contradicting it", () => {
    expect(decidePerson(P("qa-owner@example.com", { qa_session: true }))).toEqual({ class: "qa", reasons: [], evidence: ["reserved_email", "qa_session"] })
    expect(decidePerson(P("layla@gmail.com")).class).toBe("genuine")
    expect(decidePerson(P("apple.0123@users.sedra.invalid", { apple_or_google: true })).class).toBe("genuine")
    const amb: [PersonFacts, string][] = [
      [P("owner@midad-store.demo"), "legacy_seed_email"], // the seeded demo owner on arab-backup
      [P("layla@gmail.com", { flagged: true }), "email_not_reserved"],
      [P("qa-1@example.com", { apple_or_google: true }), "apple_or_google_sign_in"],
      [P("qa-1@example.com", { other_real_business: true }), "member_of_other_real_business"],
      [P(null, { flagged: true }), "no_email"],
      [P("qa-1@example.com", { account_exists: false }), "account_missing"],
    ]
    for (const [p, reason] of amb) expect(decidePerson(p)).toMatchObject({ class: "ambiguous", reasons: expect.arrayContaining([reason]) })
  })

  const base: CredentialFacts = { id: "apic_1", member_id: "tmem_1", status: "active", test_identity: false, qa_session_issued: false, issuers: issuer(P("qa@example.com")), seats: [{ tenant_id: "ten_NQ", handle: "noqat" }] }

  it("issuer rule: when both the creator and the authorizer are recorded, BOTH must be confirmed QA", () => {
    const both = (a: PersonFacts) => [{ role: "issuer" as const, person: P("qa@example.com") }, { role: "authorizer" as const, person: a }]
    expect(decideCredential({ ...base, issuers: both(P("qa-2@example.com")) }, "ten_NQ")).toMatchObject({ class: "qa", action: "revoke", evidence: ["issuer_confirmed_qa", "authorizer_confirmed_qa"] })
    expect(decideCredential({ ...base, issuers: both(P("layla@gmail.com")) }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none", reasons: ["authorizer_genuine"] })
    expect(decideCredential({ ...base, issuers: both(P("owner@midad-store.demo")) }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none", reasons: ["authorizer_legacy_seed_email"] })
    expect(decideCredential({ ...base, issuers: [{ role: "issuer", person: P("layla@gmail.com") }, { role: "authorizer", person: P("sara@gmail.com") }] }, "ten_NQ")).toMatchObject({ class: "genuine" })
    expect(decideCredential({ ...base, issuers: issuer(P("owner@midad-store.demo")) }, "ten_NQ")).toMatchObject({ class: "ambiguous", reasons: ["issuer_legacy_seed_email"] })
  })

  it("credentials: QA issuer -> revoke; permanent QA seat -> seat only; protected or other seat, or unclear issuer -> untouched", () => {
    expect(decideCredential(base, "ten_NQ")).toMatchObject({ class: "qa", action: "revoke" })
    expect(decideCredential({ ...base, seats: [...base.seats, { tenant_id: "ten_AB", handle: "arab-backup" }] }, "ten_NQ").action).toBe("revoke")
    expect(decideCredential({ ...base, seats: [...base.seats, { tenant_id: "ten_QS", handle: "qa-shop" }] }, "ten_NQ")).toMatchObject({ action: "remove_seat", reasons: ["seated_on_permanent_qa_business"] })
    expect(decideCredential({ ...base, seats: [...base.seats, { tenant_id: "ten_01M8H7213HZ8F8QN21A9WFA61M", handle: "renamed" }] }, "ten_NQ").action).toBe("remove_seat") // qa-sedra-app-1 by id
    expect(decideCredential({ ...base, seats: [...base.seats, { tenant_id: "ten_OR", handle: "other-shop" }] }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none", reasons: ["seat_on_non_qa_business"] })
    expect(decideCredential({ ...base, seats: [...base.seats, { tenant_id: "ten_FS", handle: "foulad-store" }] }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none", reasons: expect.arrayContaining(["seat_on_protected_business"]) })
    expect(decideCredential({ ...base, status: "revoked" }, "ten_NQ")).toMatchObject({ class: "qa", action: "none" })
    expect(decideCredential({ ...base, issuers: issuer(P("layla@gmail.com")) }, "ten_NQ")).toMatchObject({ class: "genuine", action: "none" })
    expect(decideCredential({ ...base, test_identity: true, issuers: issuer(P("layla@gmail.com")) }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none" })
    expect(decideCredential({ ...base, issuers: [], test_identity: true }, "ten_NQ")).toMatchObject({ class: "qa", action: "revoke" })
    expect(decideCredential({ ...base, issuers: [] }, "ten_NQ")).toMatchObject({ class: "ambiguous", action: "none" })
  })

  it("invitations: reserved invitee AND confirmed QA inviter only", () => {
    expect(decideInvitation({ id: "i", invitee_email: "team-9@example.com", inviter: P("qa@example.com") }).class).toBe("qa")
    expect(decideInvitation({ id: "i", invitee_email: null, inviter: P("qa@example.com") }).class).toBe("ambiguous")
    expect(decideInvitation({ id: "i", invitee_email: "sara@gmail.com", inviter: P("qa@example.com") }).class).toBe("ambiguous")
    expect(decideInvitation({ id: "i", invitee_email: "team-9@example.com", inviter: P("owner@midad-store.demo") }).class).toBe("ambiguous")
    expect(decideInvitation({ id: "i", invitee_email: "team-9@example.com", inviter: null }).class).toBe("ambiguous")
    expect(decideInvitation({ id: "i", invitee_email: "sara@gmail.com", inviter: P("layla@gmail.com") }).class).toBe("genuine")
  })

  it("the expected plan is the production plan log plus the owner's one credential exception on noqat", () => {
    expect(EXPECTED_PLAN).toEqual({
      noqat: { owner_seats: 1, team_seats: 123, invitations: 0, credentials: 1, credential_seats: 0, exceptions: 1 },
      "arab-backup": { owner_seats: 1, team_seats: 0, invitations: 0, credentials: 1, credential_seats: 0, exceptions: 0 },
    })
    expect(OWNER_EXCEPTIONS).toEqual([{ handle: "noqat", credential_hash: "74b08dbabff6", reason: "owner_decision_2026-11-30_legacy_seed_credential" }])
  })
})

/**
 * In-memory fake of the tables the script reads and writes; transactions snapshot and restore on rollback.
 * `prodShaped`: the production plan's shape (1 QA owner, `teamQa` QA team seats, no QA invitations, only the
 * exception credential on noqat). Otherwise extra QA credentials and QA invitations are added.
 */
function fakeDb(o: { teamQa?: number; prodShaped?: boolean } = {}) {
  const teamQa = o.teamQa ?? 2, extras = !o.prodShaped
  const people: Record<string, PersonFacts> = {
    u_qa_owner: P("qa-owner@example.com", { qa_session: true }), u_gen: P("layla.real@gmail.com"), u_flag: P("sara.real@gmail.com", { flagged: true }),
    u_apple: P("qa-apple@example.com", { apple_or_google: true }), u_demo: P("owner@midad-store.demo"), u_seed: P("seed-owner@foulad-os.dev"),
    u_qa_ab: P("qa-ab@example.com"), u_fs_owner: P("owner.real@gmail.com"), u_qs: P("qa-shop@example.com"),
  }
  for (let i = 1; i <= teamQa; i++) people[`u_qa_t${i}`] = P(`team-${i}@example.com`)
  const M = (id: string, tenant_id: string, actor_type: string, actor_id: string, role = "viewer") => ({ id, tenant_id, actor_type, actor_id, role, deleted_at: null as any })
  const state: any = {
    tenants: [
      { id: "ten_NQ", handle: "noqat", status: "active", settings: {}, domains: { hosts: ["noqat.example.org"] } },
      { id: "ten_AB", handle: "arab-backup", status: "active", settings: {}, domains: { hosts: [] } },
      { id: "ten_FS", handle: "foulad-store", status: "active", settings: {}, domains: { hosts: [] } },
      { id: "ten_QS", handle: "qa-shop", status: "active", settings: { test_business: true }, domains: { hosts: [] } },
      { id: "ten_OR", handle: "other-shop", status: "active", settings: {}, domains: { hosts: [] } },
    ],
    people,
    members: [
      M("m1", "ten_NQ", "user", "u_qa_owner", "owner"),
      ...Array.from({ length: teamQa }, (_, i) => M(`mt${i + 1}`, "ten_NQ", "user", `u_qa_t${i + 1}`, i % 2 ? "viewer" : "manager")),
      M("m4", "ten_NQ", "user", "u_gen", "operator"), M("m5", "ten_NQ", "user", "u_flag"), M("m6", "ten_NQ", "user", "u_apple"),
      M("m7", "ten_AB", "user", "u_demo", "owner"), M("m8", "ten_AB", "user", "u_qa_ab", "owner"),
      M("m9", "ten_FS", "user", "u_fs_owner", "owner"), M("m10", "ten_QS", "user", "u_qs", "owner"),
      M("c2", "ten_NQ", "api_client", "apic_gen"), M("c4", "ten_NQ", "api_client", "apic_prot"), M("c4b", "ten_FS", "api_client", "apic_prot"),
      M("c7", "ten_NQ", "api_client", "apic_other"), M("c7b", "ten_OR", "api_client", "apic_other"),
      M("c8", "ten_NQ", "api_client", "apic_seed"), M("c9", "ten_NQ", "api_client", "apic_mixed"),
      M("c5", "ten_AB", "api_client", "apic_qa_ab"), M("c6", "ten_AB", "api_client", "apic_gen_ab"),
      ...(extras ? [M("c1", "ten_NQ", "api_client", "apic_qa_nq"), M("c3", "ten_NQ", "api_client", "apic_multi"), M("c3b", "ten_QS", "api_client", "apic_multi")] : []),
    ],
    clients: [
      { id: "apic_gen", status: "active", test_identity: false, creator: "u_gen", scopes: {} },
      { id: "apic_prot", status: "active", test_identity: true, creator: "u_qa_owner", scopes: {} },
      { id: "apic_other", status: "active", test_identity: true, creator: "u_qa_owner", scopes: {} },
      // The owner's exception: active, issued by a legacy seeded identity (ambiguous), seated on noqat only.
      { id: "apic_seed", status: "active", test_identity: false, creator: "u_seed", scopes: { pending: { x: 1 } } },
      // Created by a QA identity but authorized by a genuine person: ambiguous under the both-must-be-QA rule.
      { id: "apic_mixed", status: "active", test_identity: false, creator: "u_qa_owner", authorizer: "u_gen", scopes: {} },
      { id: "apic_qa_ab", status: "active", test_identity: true, creator: "u_qa_ab", scopes: {} },
      { id: "apic_gen_ab", status: "revoked", test_identity: false, creator: "u_gen", scopes: {} },
      ...(extras ? [
        { id: "apic_qa_nq", status: "active", test_identity: false, creator: "u_qa_owner", authorizer: "u_qa_t1", scopes: {} },
        { id: "apic_multi", status: "active", test_identity: true, creator: "u_qa_t1", scopes: {} },
      ] : []),
    ],
    invitations: [
      ["inv_amb", "ten_NQ", null, "u_qa_owner", "pending"], ["inv_gen", "ten_NQ", "new.person@gmail.com", "u_gen", "pending"],
      ["inv_acc", "ten_NQ", "team-1@example.com", "u_qa_owner", "accepted"], ["inv_ab", "ten_AB", "team-7@example.com", "u_demo", "pending"],
      ["inv_qs", "ten_QS", "team-8@example.com", "u_qs", "pending"],
      ...(extras ? [["inv_qa1", "ten_NQ", "team-5@example.com", "u_qa_owner", "pending"], ["inv_qa2", "ten_NQ", "team-6@example.com", "u_qa_t1", "pending"]] : []),
    ].map(([id, tenant_id, email, invited_by, status]) => ({ id, tenant_id, email, invited_by, status })),
  }
  const sql: string[] = []
  const events: string[] = []
  const hooks: { beforeClientUpdate?: (id: string) => void } = {}
  const personRow = (uid: string | null | undefined, p = "") => {
    const f = uid ? state.people[uid] : null
    const v: any = f ?? { account_exists: false, email: null, flagged: false, qa_session: false, apple_or_google: false, other_real_business: false }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [`${p}${k}`, x]))
  }
  const live = (m: any) => m.deleted_at === null
  const handleOf = (tid: string) => state.tenants.find((t: any) => t.id === tid)?.handle
  const raw = async (q: string, b: any[] = []) => {
    sql.push(q)
    if (/^\s*delete\b/i.test(q) || /\btruncate\b|\bdrop\b/i.test(q)) throw new Error("no deletes allowed")
    if (/^(set |savepoint|release savepoint|rollback to savepoint)/.test(q.trim())) return { rows: [] }
    if (/from foulad_tenant where handle = \?/.test(q)) return { rows: state.tenants.filter((t: any) => t.handle === b[0]) }
    if (/from foulad_tenant_member m\s+where m.tenant_id = \? and m.actor_type = 'user'/.test(q))
      return { rows: state.members.filter((m: any) => live(m) && m.tenant_id === b[0] && m.actor_type === "user").map((m: any) => ({ id: m.id, actor_id: m.actor_id, role: m.role, ...personRow(m.actor_id) })) }
    if (/join foulad_api_client ac/.test(q))
      return { rows: state.members.filter((m: any) => live(m) && m.tenant_id === b[0] && m.actor_type === "api_client").map((m: any) => {
        const c = state.clients.find((x: any) => x.id === m.actor_id)
        return { member_id: m.id, id: c.id, status: c.status, test_identity: c.test_identity, qa_session_issued: false, creator_id: c.creator ?? null, ...personRow(c.creator, "creator_"), authorizer_id: c.authorizer ?? null, ...personRow(c.authorizer, "authorizer_") }
      }) }
    if (/m.actor_id in \(/.test(q)) return { rows: state.members.filter((m: any) => live(m) && m.actor_type === "api_client" && b.includes(m.actor_id)).map((m: any) => ({ actor_id: m.actor_id, tenant_id: m.tenant_id, handle: handleOf(m.tenant_id) })) }
    if (/from foulad_invitation i\s+where i.tenant_id = \?/.test(q))
      return { rows: state.invitations.filter((i: any) => i.tenant_id === b[0] && i.status === "pending").map((i: any) => ({ id: i.id, invitee_email: i.email, invited_by: i.invited_by, ...personRow(i.invited_by) })) }
    if (/status <> 'pending'/.test(q)) return { rows: [{ n: state.invitations.filter((i: any) => i.tenant_id === b[0] && i.status !== "pending").length }] }
    if (/^update foulad_tenant_member/.test(q)) {
      const m = state.members.find((x: any) => x.id === b[0] && x.tenant_id === b[1] && live(x))
      if (m) m.deleted_at = "now"
      return { rowCount: m ? 1 : 0, rows: [] }
    }
    if (/^update foulad_api_client/.test(q)) {
      hooks.beforeClientUpdate?.(b[0])
      // The race guard in the UPDATE: no live seat outside noqat / arab-backup (or, for an exception, outside this business).
      expect(q).toMatch(/and not exists \(select 1 from foulad_tenant_member sm/)
      const exception = /st\.id <> \?/.test(q)
      const blocked = state.members.some((m: any) => live(m) && m.actor_type === "api_client" && m.actor_id === b[0] && (exception ? m.tenant_id !== b[1] : !["noqat", "arab-backup"].includes(handleOf(m.tenant_id))))
      const c = !blocked && state.clients.find((x: any) => x.id === b[0] && x.status === "active")
      if (c) { c.status = "revoked"; if (c.scopes.pending) c.scopes = { ...c.scopes, pending: null } }
      return { rowCount: c ? 1 : 0, rows: [] }
    }
    if (/^update foulad_invitation/.test(q)) {
      const i = state.invitations.find((x: any) => x.id === b[0] && x.tenant_id === b[1] && x.status === "pending")
      if (i) i.status = "revoked"
      return { rowCount: i ? 1 : 0, rows: [] }
    }
    if (/^\s*insert into foulad_audit_log/.test(q)) return { rows: [] }
    if (/to_regclass/.test(q)) return { rows: [{ present: true }] }
    if (/from "order" o/.test(q)) return { rows: [{ total: 12, open: 1, last: new Date("2026-11-01") }] }
    if (/join customer cu/.test(q)) return { rows: b[0] === "ten_NQ" ? [{ email: "c1@gmail.com", has_account: true, flagged: false }, { email: "c2@example.com", has_account: true, flagged: false }] : [] }
    if (/from foulad_domain/.test(q)) return { rows: b[0] === "ten_NQ" ? [{ hostname: "shop.noqat.com", kind: "custom", status: "active", is_primary: true }] : [] }
    if (/select count\(\*\)::int as n from foulad_tenant_foulad_tenant_sales_channel/.test(q)) return { rows: [{ n: 1 }] }
    if (/foulad_tenant_foulad_tenant_api_key_api_key l join api_key/.test(q)) return { rows: [{ n: 1 }] }
    throw new Error(`unexpected sql: ${q.slice(0, 80)}`)
  }
  const pg = {
    transaction: async () => {
      const snap = JSON.stringify(state)
      events.push("begin")
      return {
        raw,
        commit: async () => { events.push("commit") },
        rollback: async () => { events.push("rollback"); const s = JSON.parse(snap); for (const k of Object.keys(s)) state[k] = s[k] },
      }
    },
  }
  const container = (logger?: any) => ({ resolve: (k: string) => (k === "logger" ? logger : pg) })
  return { state, sql, events, pg, container, hooks }
}

const WRITE = /^\s*(update|insert)\b/i
/** The fake's exception credential, matched by its hash exactly as the real one is (74b08dbabff6 in production). */
const SEED_EXCEPTION = [{ handle: "noqat" as const, credential_hash: hashId("apic_seed"), reason: "owner_decision_2026-11-30_legacy_seed_credential" }]
/** The rich fixture's own exact plan. */
const FIXTURE_PLAN: Partial<Record<"noqat" | "arab-backup", Bound>> = {
  noqat: { owner_seats: 1, team_seats: 2, invitations: 2, credentials: 2, credential_seats: 1, exceptions: 1 },
  "arab-backup": EXPECTED_PLAN["arab-backup"],
}
const ALL_ZERO = { owner_seats_removed: 0, team_seats_removed: 0, credentials_revoked: 0, exceptions_revoked: 0, credential_seats_removed: 0, invitations_revoked: 0, audit_rows: 0 }

describe("noqat / arab-backup QA revocation: run", () => {
  it("production-shaped data, real expected plan: applies exactly the plan plus the owner exception; a second apply changes nothing", async () => {
    const db = fakeDb({ teamQa: 123, prodShaped: true })
    const audits: any[] = []
    const r = await noqatArabBackupQaRevocation(db.container(), { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async (_t, row) => { audits.push(row) } })
    const [nq, ab] = r.businesses
    expect(nq).toMatchObject({ planned: EXPECTED_PLAN.noqat, ownerless: true, applied: { owner_seats_removed: 1, team_seats_removed: 123, credentials_revoked: 1, exceptions_revoked: 1, credential_seats_removed: 0, invitations_revoked: 0, audit_rows: 125 } })
    expect(nq.refused).toBeUndefined()
    expect(ab).toMatchObject({ planned: EXPECTED_PLAN["arab-backup"], ownerless: false, applied: { owner_seats_removed: 1, credentials_revoked: 1, exceptions_revoked: 0, audit_rows: 2 } })
    const c = (id: string) => db.state.clients.find((x: any) => x.id === id)
    expect(c("apic_seed")).toMatchObject({ status: "revoked", scopes: { pending: null } })
    expect(c("apic_qa_ab").status).toBe("revoked")
    for (const id of ["apic_gen", "apic_prot", "apic_other", "apic_mixed"]) expect(c(id).status).toBe("active")
    const ex = audits.filter((a) => a.input_redacted.reason === "owner_decision_2026-11-30_legacy_seed_credential")
    expect(ex).toHaveLength(1)
    expect(ex[0]).toMatchObject({ tenant_id: "ten_NQ", capability: "api_clients.revoke", input_redacted: { id: "apic_seed", classification: "ambiguous", classification_reasons: ["issuer_legacy_seed_email"] }, result_summary: { status: "revoked", owner_exception: true } })
    // The seeded demo owner on arab-backup stays; nothing deleted.
    expect(db.state.members.find((m: any) => m.id === "m7").deleted_at).toBeNull()
    expect(db.sql.some((q) => /^\s*delete\b/i.test(q))).toBe(false)

    const after = JSON.stringify(db.state)
    const again = await noqatArabBackupQaRevocation(db.container(), { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async (_t, row) => { audits.push(row) } })
    expect(JSON.stringify(db.state)).toBe(after)
    expect(audits).toHaveLength(127)
    for (const b of again.businesses) expect(b).toMatchObject({ nothing_to_do: true })
  })

  it("plans by default: read-only transaction, nothing changes", async () => {
    const db = fakeDb()
    const before = JSON.stringify(db.state)
    const r = await noqatArabBackupQaRevocation(db.container(), { expected: FIXTURE_PLAN, exceptions: SEED_EXCEPTION })
    expect(JSON.stringify(db.state)).toBe(before)
    expect(db.sql.filter((q) => WRITE.test(q))).toEqual([])
    expect(db.sql[0]).toBe("set transaction read only")
    expect(db.events.filter((e) => e === "commit")).toEqual([])
    expect(r.businesses[0]).toMatchObject({ handle: "noqat", dry_run: true, ownerless: true, planned: FIXTURE_PLAN.noqat })
    expect(r.businesses[0].refused).toBeUndefined()
    expect(r.readiness[0]).toMatchObject({ as_of: "current_state (plan only, nothing changed)" })
  })

  it("applies only confirmed QA plus the exception, soft-removes seats, never deletes, never touches other businesses", async () => {
    const db = fakeDb()
    const audits: any[] = []
    const r = await noqatArabBackupQaRevocation(db.container(), { apply: true, expected: FIXTURE_PLAN, exceptions: SEED_EXCEPTION, insertAudit: async (_t, row) => { audits.push(row) } })
    const [nq] = r.businesses
    expect(nq.applied).toEqual({ owner_seats_removed: 1, team_seats_removed: 2, credentials_revoked: 2, exceptions_revoked: 1, credential_seats_removed: 1, invitations_revoked: 2, audit_rows: 8 })
    const m = (id: string) => db.state.members.find((x: any) => x.id === id)
    for (const id of ["m1", "mt1", "mt2", "c3", "m8"]) expect(m(id).deleted_at).toBe("now")
    for (const id of ["m4", "m5", "m6", "m7", "m9", "m10", "c1", "c2", "c3b", "c4", "c4b", "c5", "c6", "c7", "c7b", "c8", "c9"]) expect(m(id).deleted_at).toBeNull()
    const c = (id: string) => db.state.clients.find((x: any) => x.id === id)
    for (const id of ["apic_qa_nq", "apic_seed", "apic_qa_ab"]) expect(c(id).status).toBe("revoked")
    for (const id of ["apic_gen", "apic_multi", "apic_prot", "apic_other", "apic_mixed"]) expect(c(id).status).toBe("active")
    const inv = Object.fromEntries(db.state.invitations.map((i: any) => [i.id, i.status]))
    expect(inv).toEqual({ inv_amb: "pending", inv_gen: "pending", inv_acc: "accepted", inv_ab: "pending", inv_qs: "pending", inv_qa1: "revoked", inv_qa2: "revoked" })
    const writes = db.sql.filter((q) => WRITE.test(q))
    expect(writes.every((q) => /^update (foulad_tenant_member|foulad_api_client|foulad_invitation) /.test(q))).toBe(true)
    expect(audits.every((a) => ["ten_NQ", "ten_AB"].includes(a.tenant_id) && a.channel === "migration.qa")).toBe(true)
    expect(nq.ambiguous!.credentials.map((x) => [x.hash, x.reasons])).toEqual([
      [hashId("apic_prot"), ["seat_on_protected_business"]], [hashId("apic_other"), ["seat_on_non_qa_business"]], [hashId("apic_mixed"), ["authorizer_genuine"]],
    ])
    expect(nq.ambiguous!.owner_exceptions).toEqual([{ hash: hashId("apic_seed"), reasons: ["owner_decision_2026-11-30_legacy_seed_credential", "issuer_legacy_seed_email"] }])
  })

  it("the real exception matches only its own hash: a different credential is never taken", async () => {
    const db = fakeDb({ teamQa: 123, prodShaped: true })
    const r = await cleanUpBusiness(db.pg, "noqat", { apply: true, insertAudit: async () => undefined }) // OWNER_EXCEPTIONS: 74b08dbabff6
    expect(r).toMatchObject({ refused: "differs_from_plan", differs: ["credentials", "exceptions"], planned: { credentials: 0, exceptions: 0 } })
    expect(db.state.clients.find((x: any) => x.id === "apic_seed").status).toBe("active")
    expect(db.state.members.find((x: any) => x.id === "m1").deleted_at).toBeNull()
  })

  it("the exception is limited to noqat and to a credential seated on noqat alone", async () => {
    const db = fakeDb({ teamQa: 123, prodShaped: true })
    db.state.members.push({ id: "c8b", tenant_id: "ten_AB", actor_type: "api_client", actor_id: "apic_seed", role: "viewer", deleted_at: null })
    const r = await cleanUpBusiness(db.pg, "noqat", { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async () => undefined })
    expect(r).toMatchObject({ refused: "differs_from_plan", differs: ["credentials", "exceptions"] })
    const ab = await cleanUpBusiness(fakeDb({ prodShaped: true }).pg, "arab-backup", { apply: true, exceptions: [{ ...SEED_EXCEPTION[0], handle: "noqat" }], insertAudit: async () => undefined })
    expect(ab.planned!.exceptions).toBe(0)
  })

  it("any difference from the expected plan changes nothing for that business", async () => {
    const db = fakeDb({ teamQa: 122, prodShaped: true })
    const before = JSON.stringify(db.state)
    const r = await noqatArabBackupQaRevocation(db.container(), { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async () => undefined })
    expect(r.businesses[0]).toMatchObject({ refused: "differs_from_plan", differs: ["team_seats"] })
    expect(r.businesses[0].applied).toBeUndefined()
    // arab-backup still matches its own plan and is applied on its own.
    expect(r.businesses[1].applied).toMatchObject({ owner_seats_removed: 1, credentials_revoked: 1 })
    const s = JSON.parse(before)
    s.members.find((m: any) => m.id === "m8").deleted_at = "now"
    s.clients.find((c: any) => c.id === "apic_qa_ab").status = "revoked"
    expect(JSON.stringify(db.state)).toBe(JSON.stringify(s))
  })

  it("race: a seat added between the read and the UPDATE blocks the revoke and rolls the whole business back", async () => {
    const db = fakeDb({ teamQa: 123, prodShaped: true })
    const before = JSON.stringify(db.state)
    db.hooks.beforeClientUpdate = (id) => {
      if (id === "apic_seed") db.state.members.push({ id: "late", tenant_id: "ten_QS", actor_type: "api_client", actor_id: "apic_seed", role: "viewer", deleted_at: null })
    }
    const r = await cleanUpBusiness(db.pg, "noqat", { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async () => undefined })
    expect(r).toMatchObject({ refused: "changed_during_apply", changed_meanwhile: 1 })
    expect(JSON.stringify(db.state)).toBe(before) // the rollback also undid the late seat (the fake snapshots everything)
    expect(db.events.at(-1)).toBe("rollback")
  })

  it("is atomic per business: a failing audit insert leaves that business unchanged", async () => {
    const db = fakeDb({ teamQa: 123, prodShaped: true })
    const before = JSON.stringify(db.state)
    await expect(cleanUpBusiness(db.pg, "noqat", { apply: true, exceptions: SEED_EXCEPTION, insertAudit: async () => { throw new Error("audit down") } })).rejects.toThrow("audit down")
    expect(JSON.stringify(db.state)).toBe(before)
  })

  it("refuses any handle outside noqat / arab-backup", async () => {
    const db = fakeDb()
    expect(await cleanUpBusiness(db.pg, "foulad-store" as any, { apply: true })).toMatchObject({ refused: "protected_or_qa_business" })
    expect(db.sql).toEqual([])
  })

  it("phase 1 (plan script, its re-run) never writes; phase 2 (apply script, its re-run) applies under the APPLY marker", async () => {
    const lines: string[] = []
    const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) }
    const db = fakeDb()
    const before = JSON.stringify(db.state)
    await planScript({ container: db.container(logger) as any })
    await planRerun({ container: db.container(logger), args: [] } as any)
    expect(JSON.stringify(db.state)).toBe(before)
    expect(db.sql.filter((q) => WRITE.test(q))).toEqual([])
    expect(lines.every((l) => l.replace(/^WARN /, "").startsWith("[sedra] PLAN noqat/arab-backup"))).toBe(true)

    // The apply script with the real expected plan: this fixture differs (noqat), so noqat changes nothing; arab-backup applies.
    const applied: string[] = []
    const alog = { info: (m: string) => applied.push(m), warn: (m: string) => applied.push(`WARN ${m}`) }
    await applyScript({ container: db.container(alog) as any })
    expect(applied.every((l) => l.replace(/^WARN /, "").startsWith("[sedra] APPLY noqat/arab-backup"))).toBe(true)
    expect(applied.some((l) => l.startsWith("WARN") && l.includes(" noqat NOT applicable") && l.includes("differs_from_plan"))).toBe(true)
    expect(db.state.clients.find((c: any) => c.id === "apic_qa_ab").status).toBe("revoked")
    await applyRerun({ container: db.container(alog) } as any) // idempotent
    expect(applied.some((l) => l.includes(" arab-backup:") && l.includes("\"nothing_to_do\":true"))).toBe(true)

    const text = [...lines, ...applied].join("\n")
    for (const raw of ["@example.com", "@gmail.com", ".demo", "foulad-os.dev", "u_qa_owner", "apic_seed", "ten_NQ", "inv_qa1", "shop.noqat.com"]) expect(text).not.toContain(raw)
    // Domain hashes are salted with the business: the bare hostname hash never appears.
    expect(text).not.toContain(hashId("shop.noqat.com"))
    expect(text).toContain(hashId("ten_NQ|shop.noqat.com"))
  })

  it("never fails a deploy, even when the logger or the database is unavailable", async () => {
    const broken = { resolve: (k: string) => { if (k === "logger") throw new Error("no logger"); return { transaction: async () => { throw new Error("db down") } } } }
    await expect(applyScript({ container: broken as any })).resolves.toBeUndefined()
    await expect(runAndLog(broken)).resolves.toBeUndefined()
    const lines: string[] = []
    const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) }
    const down = { resolve: (k: string) => (k === "logger" ? logger : { transaction: async () => { throw new Error("db down") } }) }
    await expect(applyScript({ container: down as any })).resolves.toBeUndefined()
    expect(lines.some((l) => l.startsWith("WARN [sedra] APPLY noqat/arab-backup"))).toBe(true)
  })
})
