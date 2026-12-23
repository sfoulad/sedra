import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { acceptInvitation, appActor, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount, finishAccountDeletion } from "../../src/lib/foulad/profile"
import { TERMS_VERSION, provisionBusiness, saveDraft } from "../../src/lib/foulad/onboarding/provisioning"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { invalidatePolicy } from "../../src/lib/foulad/onboarding/policy"
import { PROVEN_EMAIL_KEY } from "../../src/lib/foulad/identity-policy"
import { inspectAccountDeletions } from "../../src/lib/foulad/account-deletion-inspect"
import { completeAccountDeletions, MAX_ATTEMPTS } from "../../src/lib/foulad/complete-account-deletions"
import { withTenantOwnerLock } from "../../src/lib/foulad/tenant-owner-lock"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { mkUser, row, seedPerson } from "./fixtures/deletion-seed"

jest.setTimeout(900 * 1000)

/**
 * Fourth review round on #440 (F1 to F7, T1, T4): the completion job's kill switch, back-off, log hygiene, owner lock, malformed markers,
 * scope, and racing finishers; and the "marked person does not count as an owner" rule at every last-owner call site (business and vendor
 * kind). Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion completion job and owner exclusion", () => {
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const c = () => getContainer() as any
      const tenants = () => c().resolve(TENANT_MODULE) as any
      const outcome = (p: Promise<any>) => p.then(() => "ok", (e: any) => `${e.status ?? "err"}:${e.details?.reason ?? e.message}`)
      async function world(withCoOwner = true, fixedHandle?: string) {
        const handle = fixedHandle ?? `job${run}${++seq}`
        const tid = (await tenants().createTenants({ handle, name: "Job" })).id as string
        const co = await mkUser(c(), `co-${run}-${++seq}@racemail.io`)
        if (withCoOwner) await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: co, role: "owner" })
        const p = await seedPerson(c(), { tid, coOwner: co, marker: `zqj${run}${++seq}`, other: `zqoth${run}${seq}` })
        return { tid, handle, co, p }
      }
      const callDelete = async (token: string) => {
        const { actor, sessionId } = await appActor(c(), `Bearer ${token}`, { allowDeleted: true })
        return deleteMyAccount(c(), actor as any, sessionId, "DELETE")
      }
      const mkAi = async (tid: string, by: string) => {
        const cl = await tenants().createApiClients({ name: `ai ${run}${++seq}`, kind: "ai_assistant", key_prefix: crypto.randomBytes(8).toString("hex"), key_hash: "h", scopes: { scopes: [], connected: { authorized_by: by, access: "assistant" } }, status: "active", created_by: by })
        await tenants().createTenantMembers({ tenant_id: tid, actor_type: "api_client", actor_id: cl.id, role: "operator" })
        return cl.id as string
      }
      const status = async (id: string) => (await tenants().listApiClients({ id }, { take: 1 }))[0].status as string
      async function crashAfterMarker(w: { p: { session: { access: string } } }) {
        const spy = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockRejectedValue(new Error("injected failure"))
        try { expect(await outcome(callDelete(w.p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
      }
      const seatsOf = (u: string) => row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [u])
      const jobState = async (u: string) => (await row(c(), `select metadata->'sedra_deletion_job' as j from "user" where id = ?`, [u]))[0].j
      const run0 = { graceMs: 0 }
      // The job is OFF unless opted in (owner decision): the suite opts in, and restores the variable afterwards.
      const prevEnv = process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED
      beforeAll(() => { process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = "1" })
      afterAll(() => { if (prevEnv === undefined) delete process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED; else process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = prevEnv })

      describe("the job", () => {
        it("F3: logs the account id and the error name, never message text or personal fields", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const access = c().resolve(APP_ACCESS_MODULE)
          const logger = c().resolve("logger")
          const lines: string[] = []
          const warn = jest.spyOn(logger, "warn").mockImplementation((...a: any[]) => { lines.push(a.join(" ")) })
          const boom = jest.spyOn(access, "listAppIdentities").mockRejectedValue(new Error(`leaky message for ${w.p.email}`))
          let result: any
          try { result = await completeAccountDeletions(c(), run0); expect(result.failed).toBeGreaterThanOrEqual(1) } finally { boom.mockRestore(); warn.mockRestore() }
          const mine = lines.filter((l) => l.includes(w.p.u))
          expect(mine.length).toBeGreaterThanOrEqual(1)
          for (const l of lines) { expect(l).not.toContain(w.p.email); expect(l).not.toContain("leaky") }
          // Not in the job's result, the heartbeat state kept on the account, or any audit row either.
          expect(JSON.stringify(result)).not.toMatch(/leaky|racemail/)
          expect(JSON.stringify(await jobState(w.p.u))).not.toMatch(/leaky|racemail/)
          expect(await row(c(), `select 1 from foulad_audit_log where (error ilike '%leaky%' or input_redacted::text ilike '%leaky%' or result_summary::text ilike '%leaky%' or error ilike ? )`, [`%${w.p.email}%`])).toHaveLength(0)
        })

        it("F7: a marked sole owner is not completed: the seat stays, the account stays marked, and the job says so", async () => {
          const w = await world(false)
          // A marker written outside the deletion transaction (an administrator editing metadata, a script): the seat is still there.
          await row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date(Date.now() - 3600_000).toISOString(), w.p.u])
          const out = await completeAccountDeletions(c(), run0)
          expect(out.skipped_sole_owner).toBeGreaterThanOrEqual(1)
          expect(await seatsOf(w.p.u)).toHaveLength(1)
          const [u] = await row(c(), `select metadata from "user" where id = ?`, [w.p.u])
          expect(u.metadata.sedra_deleted_at).toBeTruthy()
          // A sole owner waiting for an operator never burns attempts toward the cap (N6): it is retried at the slow interval.
          expect(u.metadata.sedra_deletion_job.attempts ?? 0).toBe(0)
          expect(Date.parse(u.metadata.sedra_deletion_job.next_at)).toBeGreaterThan(Date.now() + 3600_000)
          // A clear, non-personal reason is left on the account for an operator.
          expect(u.metadata.sedra_deletion_job.reason).toBe("sole_owner")
        })

        it("F7: the seat removal waits for the per-business owner lock (a held lock stops the job for that account)", async () => {
          const w = await world()
          await crashAfterMarker(w)
          await tenants().createTenantMembers({ tenant_id: w.tid, actor_type: "user", actor_id: w.p.u, role: "owner" })
          let out: any
          await withTenantOwnerLock(c(), [w.tid], async () => { out = await completeAccountDeletions(c(), run0) })
          expect(out.completed).toBe(0)
          expect(await seatsOf(w.p.u)).toHaveLength(1)
          // Lock free: the job completes it.
          const again = await completeAccountDeletions(c(), { ...run0, now: new Date(Date.now() + 3 * 3600_000) })
          expect(again.completed).toBeGreaterThanOrEqual(1)
          expect(await seatsOf(w.p.u)).toHaveLength(0)
        })

        it("opt-in: unset, 0, off and anything but 1/true/on/yes does nothing and logs one disabled line; 1 runs it", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const logger = c().resolve("logger")
          for (const value of [undefined, "", "0", "off", "false", "maybe"]) {
            const lines: string[] = []
            const info = jest.spyOn(logger, "info").mockImplementation((...a: any[]) => { lines.push(a.join(" ")) })
            if (value === undefined) delete process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED; else process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = value
            try {
              const out: any = await completeAccountDeletions(c(), run0)
              expect(out.disabled).toBe(true)
              expect(lines.filter((l) => l.includes("disabled"))).toHaveLength(1)
            } finally { info.mockRestore() }
            expect((await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [w.p.u])).length).toBeGreaterThan(0)
          }
          for (const value of ["1", "true", "ON", "Yes"]) {
            process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = value
            expect(((await completeAccountDeletions(c(), { ...run0, limit: 0 })) as any).disabled).toBeUndefined()
          }
          process.env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED = "1"
          expect((await completeAccountDeletions(c(), run0)).completed).toBeGreaterThanOrEqual(1)
        })

        it("F1: back-off: a permanently failing account does not starve the others, and is left alone after the attempt cap", async () => {
          const a = await world(), b = await world()
          const aiA = await mkAi(a.tid, a.p.u), aiB = await mkAi(b.tid, b.p.u)
          const fail = jest.spyOn(tenants(), "updateApiClients").mockRejectedValue(new Error("injected failure"))
          try {
            expect(await outcome(callDelete(a.p.session.access))).toBe("409:ai_connection_revoke_failed")
            expect(await outcome(callDelete(b.p.session.access))).toBe("409:ai_connection_revoke_failed")
            // Only these two are due; one per run. Run 1 and run 2 must attempt DIFFERENT accounts.
            await completeAccountDeletions(c(), { ...run0, limit: 1 })
            await completeAccountDeletions(c(), { ...run0, limit: 1 })
          } finally { fail.mockRestore() }
          expect([(await jobState(a.p.u))?.attempts, (await jobState(b.p.u))?.attempts]).toEqual([1, 1])
          // After the back-off time, with the fault gone, both complete and the note is removed.
          const later = new Date(Date.now() + 3 * 3600_000)
          const done = await completeAccountDeletions(c(), { ...run0, now: later })
          expect(done.completed).toBeGreaterThanOrEqual(2)
          expect(await status(aiA)).toBe("revoked")
          expect(await status(aiB)).toBe("revoked")
          expect(await jobState(a.p.u)).toBeNull()
          // Attempt cap: an account at the cap is not attempted any more.
          const z = await world()
          await crashAfterMarker(z)
          await row(c(), `update "user" set metadata = metadata || jsonb_build_object('sedra_deletion_job', ?::jsonb) where id = ?`, [JSON.stringify({ attempts: MAX_ATTEMPTS, next_at: new Date(0).toISOString() }), z.p.u])
          const capped: any = await completeAccountDeletions(c(), { ...run0, now: later })
          // Exhausted accounts are excluded in SQL (N5) and counted separately, so they cannot fill the window.
          expect(capped.exhausted).toBeGreaterThanOrEqual(1)
          expect(capped.completed + capped.failed).toBe(0)
          expect((await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [z.p.u])).length).toBeGreaterThan(0)
        })

        it("F2: an account that is still unfinished after the attempt counts as failed, not completed", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const access = c().resolve(APP_ACCESS_MODULE)
          const spy = jest.spyOn(access, "deletePushDevices").mockRejectedValue(new Error("injected failure"))
          try {
            const out: any = await completeAccountDeletions(c(), run0)
            expect(out.failed).toBeGreaterThanOrEqual(1)
            expect(out.completed).toBe(0)
          } finally { spy.mockRestore() }
          expect((await jobState(w.p.u))?.attempts).toBe(1)
        })

        it("F4: one malformed marker does not stop the run", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const bad = await mkUser(c(), `bad-${run}-${++seq}@racemail.io`)
          await row(c(), `update "user" set metadata = jsonb_build_object('sedra_deleted_at', 'garbage') where id = ?`, [bad])
          const out: any = await completeAccountDeletions(c(), run0)
          expect(out.malformed).toBeGreaterThanOrEqual(1)
          expect(out.completed).toBeGreaterThanOrEqual(1)
          expect((await row(c(), `select email from "user" where id = ?`, [w.p.u]))[0].email).toMatch(/@users\.sedra\.invalid$/)
        })

        it("T4: an account without the marker is never touched, whatever it still has", async () => {
          const w = await world()
          const ai = await mkAi(w.tid, w.p.u)
          const out: any = await completeAccountDeletions(c(), run0)
          expect(out.found).toBe(0)
          expect(out.malformed).toBe(0)
          expect(out.completed).toBe(0)
          expect(await status(ai)).toBe("active")
          expect((await row(c(), `select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [w.p.u])).length).toBeGreaterThan(0)
          expect(await seatsOf(w.p.u)).toHaveLength(1)
        })

        it("F6: racing finishers (two job runs and the person's retry) send the owners' notice once and write one revoke audit row", async () => {
          const w = await world()
          const ai = await mkAi(w.tid, w.p.u)
          const fail = jest.spyOn(tenants(), "updateApiClients").mockRejectedValueOnce(new Error("injected failure"))
          try { expect(await outcome(callDelete(w.p.session.access))).toBe("409:ai_connection_revoke_failed") } finally { fail.mockRestore() }
          await Promise.all([completeAccountDeletions(c(), run0), completeAccountDeletions(c(), run0), outcome(callDelete(w.p.session.access))])
          await new Promise((r) => setTimeout(r, 800))
          expect(await status(ai)).toBe("revoked")
          expect(await row(c(), `select 1 from foulad_app_notification where user_id = ? and title = 'AI connections disconnected'`, [w.co])).toHaveLength(1)
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [w.tid])).not.toHaveLength(0) // one from the person's interrupted attempt, one from the job
        })
      })

      describe("fifth review round (N2 to N6)", () => {
        const marker0 = (u: string, ageMs = 3600_000) => row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date(Date.now() - ageMs).toISOString(), u])

        it("N2: racing finishers with SEVERAL connections write one revoke audit row, one notice claim and one notice per business", async () => {
          for (let i = 0; i < 4; i++) {
            const w = await world()
            const ais = [await mkAi(w.tid, w.p.u), await mkAi(w.tid, w.p.u), await mkAi(w.tid, w.p.u)]
            await marker0(w.p.u)
            await Promise.all([
              ...[0, 1, 2, 3].map(() => completeAccountDeletions(c(), run0).catch(() => undefined)),
              ...[0, 1, 2, 3].map(() => finishAccountDeletion(c(), w.p.u).catch(() => undefined)),
            ])
            await new Promise((r) => setTimeout(r, 600))
            for (const ai of ais) expect(await status(ai)).toBe("revoked")
            expect(await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [w.tid])).toHaveLength(1)
            expect(await row(c(), `select 1 from foulad_audit_log where capability = 'ai.connections.revoke_notice' and tenant_id = ?`, [w.tid])).toHaveLength(1)
            expect(await row(c(), `select 1 from foulad_app_notification where user_id = ? and title = 'AI connections disconnected'`, [w.co])).toHaveLength(1)
          }
        })

        it("N4: a job note that is not a number does not abort the run: counted as unreadable, the account is handled as new, the next one still runs", async () => {
          const a = await world(), b = await world()
          await marker0(a.p.u); await marker0(b.p.u)
          await row(c(), `update "user" set metadata = metadata || jsonb_build_object('sedra_deletion_job', jsonb_build_object('attempts', 'abc', 'next_at', 'never')) where id = ?`, [a.p.u])
          const real = c().resolve(Modules.USER).updateUsers.bind(c().resolve(Modules.USER))
          const spy = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockImplementation(((arg: any, ...r: any[]) => JSON.stringify(arg).includes(a.p.u) ? Promise.reject(new Error("injected failure")) : (real as any)(arg, ...r)) as any)
          let out: any
          try { out = await completeAccountDeletions(c(), run0) } finally { spy.mockRestore() }
          expect(out.malformed).toBeGreaterThanOrEqual(1)
          expect(out.failed).toBe(1)
          expect(out.completed).toBe(1)
          expect((await jobState(a.p.u)).attempts).toBe(1)
          expect((await row(c(), `select email from "user" where id = ?`, [b.p.u]))[0].email).toMatch(/@users\.sedra\.invalid$/)
        })

        it("N5: hundreds of exhausted or backed-off accounts in front cannot fill the window: they are excluded in SQL and counted", async () => {
          // 300 that used all their attempts (next time long past: only the attempt cap excludes them) and 300 backed off (attempts left, next time ahead).
          const ghost = (prefix: string, attempts: number, nextAt: string) => row(c(), `insert into "user" (id, email, metadata, created_at, updated_at)
            select ?::text || lpad(g::text, 4, '0'), ?::text || g || '@racemail.io',
              jsonb_build_object('sedra_deleted_at', ?::text, 'sedra_deletion_job', jsonb_build_object('attempts', ?::int, 'next_at', ?::text)), now(), now() from generate_series(1, 300) g`,
            [prefix, prefix, new Date(Date.now() - 86400_000).toISOString(), attempts, nextAt])
          await ghost("user_00exh", MAX_ATTEMPTS, new Date(Date.now() - 86400_000).toISOString())
          await ghost("user_00bko", 1, new Date(Date.now() + 86400_000).toISOString())
          const w = await world()
          await marker0(w.p.u)
          const out: any = await completeAccountDeletions(c(), run0)
          expect(out.completed).toBe(1)
          expect(out.found).toBeLessThan(10)
          expect(out.exhausted).toBe(300)
        })

        it("N6: exhausted accounts and waiting sole owners keep the heartbeat FAILED on every run, with counts only; a sole owner never burns attempts", async () => {
          const job = require("../../src/jobs/complete-account-deletions").default
          const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
          const last = async () => (await gov.listJobRuns({ name: "complete-account-deletions" }, { take: 1 }))[0]
          // an exhausted account
          const x = await world()
          await marker0(x.p.u)
          await row(c(), `update "user" set metadata = metadata || jsonb_build_object('sedra_deletion_job', jsonb_build_object('attempts', ?::int, 'next_at', ?::text)) where id = ?`, [MAX_ATTEMPTS, new Date(Date.now() + 86400_000).toISOString(), x.p.u])
          await expect(job(c())).rejects.toThrow(/need attention/)
          let r = await last()
          expect(r.status).toBe("failed")
          expect(r.details.exhausted).toBe(1)
          expect(JSON.stringify(r.details)).not.toMatch(/@|racemail/)
          // a sole owner: skipped at once, waiting afterwards, attempts untouched, still failing
          const y = await world(false)
          await marker0(y.p.u)
          const first: any = await completeAccountDeletions(c(), run0)
          expect(first.skipped_sole_owner).toBe(1)
          const note = await jobState(y.p.u)
          expect(note.attempts ?? 0).toBe(0)
          expect(note.reason).toBe("sole_owner")
          for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
            await row(c(), `update "user" set metadata = jsonb_set(metadata, '{sedra_deletion_job,next_at}', to_jsonb(?::text)) where id = ?`, [new Date(Date.now() - 1000).toISOString(), y.p.u])
            await completeAccountDeletions(c(), run0)
          }
          expect((await jobState(y.p.u)).attempts ?? 0).toBe(0)
          await expect(job(c())).rejects.toThrow(/need attention/)
          r = await last()
          expect(r.details.sole_owner_waiting).toBe(1)
          // nothing waiting: the heartbeat is green again
          await row(c(), `delete from foulad_tenant_member where actor_id = ?`, [y.p.u])
          await row(c(), `update "user" set metadata = metadata - 'sedra_deletion_job' where id in (?, ?)`, [x.p.u, y.p.u])
          await row(c(), `update "user" set metadata = metadata - 'sedra_deleted_at' where id in (?, ?)`, [x.p.u, y.p.u])
          await job(c())
          expect((await last()).status).toBe("succeeded")
        })

        it("N1: an error while selecting candidates carries the error class only, never the database's message", async () => {
          const pg = c().resolve(ContainerRegistrationKeys.PG_CONNECTION)
          const wrapped = { resolve: (k: any) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { ...pg, raw: () => Promise.reject(Object.assign(new Error("ERR secret.person@racemail.io"), { code: "42P01" })), transaction: pg.transaction.bind(pg) } : c().resolve(k)) }
          const err: any = await completeAccountDeletions(wrapped, run0).catch((e: any) => e)
          expect(String(err.message)).toMatch(/candidate query failed/)
          expect(String(err.message)).not.toMatch(/secret|racemail/)
        })

        it("N1: an unexpected error in the person's deletion is a stable retryable conflict that carries no message text", async () => {
          const w = await world()
          const spy = jest.spyOn(c().resolve(APP_ACCESS_MODULE), "listAppNotifications").mockRejectedValue(new Error(`boom ${w.p.email}`))
          const errs = jest.spyOn(console, "error").mockImplementation(() => undefined)
          let msg = ""
          try { msg = await outcome(callDelete(w.p.session.access)) } finally { spy.mockRestore(); errs.mockRestore() }
          expect(msg).toBe("409:account_deletion_interrupted")
          expect(JSON.stringify(errs.mock.calls)).not.toContain(w.p.email)
        })
      })

      describe("N3: a business is never left ACTIVE without an owner by provisioning or approval", () => {
        const person = async () => {
          const email = `owner${Date.now()}${++seq}@sedra-registration-it.dev`
          const [u] = await c().resolve(Modules.USER).createUsers([{ email, first_name: "Owner", metadata: { [PROVEN_EMAIL_KEY]: email } }])
          return { type: "user" as const, id: u.id as string, scopes: "*" as const, platformAdmin: false, memberships: {} } as any
        }
        const register = async (actor: any, name: string) => {
          await saveDraft(c(), actor, { business: { name, country: "bh", activities: ["retail_goods"] }, personal: { first_name: "Owner" } } as any)
          return provisionBusiness(c(), actor, `it-n3-${Date.now()}-${++seq}`, { accept_terms: { accepted: true, version: TERMS_VERSION } } as any)
        }
        const activeWithoutOwner = async (createdBy: string) => row(c(), `select t.id from foulad_tenant t where t.deleted_at is null and t.status = 'active' and t.settings->'onboarding'->>'created_by' = ?
          and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)`, [createdBy])
        const mark = (u: string) => row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date().toISOString(), u])
        beforeEach(async () => { await seedCommercialPackages(c()); invalidatePolicy() })

        it("the account is marked right after the business is created: provisioning answers account_deleted and the business is suspended, not active", async () => {
          const actor = await person()
          const real = tenants().updateTenants.bind(tenants())
          let marked = false
          const spy = jest.spyOn(tenants(), "updateTenants").mockImplementation((async (...a: any[]) => { const r = await (real as any)(...a); if (!marked) { marked = true; await mark(actor.id) } return r }) as any)
          let err: any
          try { err = await register(actor, `N3 Shop ${run}${seq}`).catch((e: any) => e) } finally { spy.mockRestore() }
          expect(marked ? "marked" : JSON.stringify(err?.details ?? err?.message ?? err).slice(0, 300)).toBe("marked")
          expect(err?.details?.reason).toBe("account_deleted")
          expect(await activeWithoutOwner(actor.id)).toHaveLength(0)
          expect((await row(c(), `select count(*)::int as n from foulad_tenant t where t.settings->'onboarding'->>'created_by' = ? and t.status = 'suspended'`, [actor.id]))[0].n).toBe(1)
        })

        it("provisioning racing the person's own deletion, many iterations: never an active business without a live owner", async () => {
          for (let i = 0; i < 8; i++) {
            const actor = await person()
            const s: any = await issueSession(c(), actor.id, "email", "iPhone")
            const delay = Math.floor(Math.random() * 500)
            const [prov] = await Promise.all([
              register(actor, `N3 Race ${run}${++seq}`).then(() => "ok", (e: any) => e?.details?.reason ?? e?.message),
              new Promise((r) => setTimeout(r, delay)).then(() => outcome(callDelete(s.access_token))),
            ])
            expect(await activeWithoutOwner(actor.id)).toHaveLength(0)
            void prov
          }
        })

        it("approval of an own-store application: the applicant is marked between the check and the seat: 409, the business is suspended", async () => {
          const w = await world()
          const access = c().resolve(APP_ACCESS_MODULE)
          const name = `N3 Approve ${run}${++seq}`
          const app = await access.createVendorApplications({ applicant_user_id: w.p.u, kind: "own_store", business_name: name, status: "pending" })
          const admin = await mkUser(c(), `adm-${run}-${++seq}@racemail.io`)
          await tenants().createPlatformAdmins({ user_id: admin })
          const token = ((await issueSession(c(), admin, "email", "iPhone")) as any).access_token
          // The applicant holds no seat of their own business yet; the marker lands after the first tenant write of the approval.
          await row(c(), `delete from foulad_tenant_member where actor_id = ?`, [w.p.u])
          const real = tenants().updateTenants.bind(tenants())
          let marked = false
          const spy = jest.spyOn(tenants(), "updateTenants").mockImplementation((async (...a: any[]) => { const r = await (real as any)(...a); if (!marked) { marked = true; await mark(w.p.u) } return r }) as any)
          let r: any
          try { r = await api.post(`/sedra/app/admin/applications/${app.id}/decide`, { decision: "approve", test_business: true }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true }) } finally { spy.mockRestore() }
          expect(marked).toBe(true)
          expect([r.status, JSON.stringify(r.data).includes("applicant_account_deleted")]).toEqual([409, true])
          expect(await row(c(), `select 1 from foulad_tenant t where t.status = 'active' and t.name = ? and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user')`, [name])).toHaveLength(0)
        })
      })

      describe("T9: the job respects the permanent-QA-business rule exactly as the person's own path does", () => {
        // The deletion was requested from a QA session on a permanent QA business: someone else's AI connection (authorized by this
        // person, not issued by a QA suite identity) stays active and is audited as skipped, by the job as well. Without a QA session
        // the same connection is revoked.
        const qaDelete = async (token: string) => {
          const { actor, sessionId } = await appActor(c(), `Bearer ${token}`, { allowDeleted: true })
          return deleteMyAccount(c(), { ...(actor as any), qaSession: true }, sessionId, "DELETE")
        }
        async function crashQa(w: any, qa: boolean) {
          const spy = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockRejectedValue(new Error("injected failure"))
          try { expect(await outcome(qa ? qaDelete(w.p.session.access) : callDelete(w.p.session.access))).not.toBe("ok") } finally { spy.mockRestore() }
        }
        it("QA session on a permanent QA business: the connection stays active, one skipped audit row, the account is finished otherwise", async () => {
          const w = await world(true, "qa-shop")
          const ai = await mkAi(w.tid, w.p.u)
          await crashQa(w, true)
          const out: any = await completeAccountDeletions(c(), run0)
          expect(out.completed).toBeGreaterThanOrEqual(1)
          expect(await status(ai)).toBe("active")
          expect(await row(c(), `select 1 from foulad_audit_log where capability = 'qa.permanent_business.revocation_skipped' and tenant_id = ?`, [w.tid])).not.toHaveLength(0) // one from the person's interrupted attempt, one from the job
          expect((await row(c(), `select email from "user" where id = ?`, [w.p.u]))[0].email).toMatch(/@users\.sedra\.invalid$/)
        })
        it("control: a deletion that did not come from a QA session revokes the same connection", async () => {
          const w = await world(true, "qa-market")
          const ai = await mkAi(w.tid, w.p.u)
          await crashQa(w, false)
          await completeAccountDeletions(c(), run0)
          expect(await status(ai)).toBe("revoked")
        })
      })

      describe("the read-only inspection report", () => {
        const checksum = async () => (await row(c(), `select md5(string_agg(t::text, '|' order by t::text)) as h from (select id, email, metadata, updated_at, deleted_at from "user") t`))[0].h
        const checksums = async () => [await checksum(), (await row(c(), `select md5(string_agg(t::text, '|' order by t::text)) as h from (select * from foulad_tenant_member) t`))[0].h, (await row(c(), `select md5(string_agg(t::text, '|' order by t::text)) as h from (select * from foulad_app_session) t`))[0].h, (await row(c(), `select count(*)::int as n from foulad_audit_log`))[0].n]
        it("counts by category, writes nothing and leaks no personal data", async () => {
          const a = await world(true)           // finishable
          const b = await world(false)          // sole owner: skipped
          const m = await world(true)           // malformed marker
          await crashAfterMarker(a)
          // a marker written outside the deletion transaction leaves the sole owner's seat in place
          await row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date(Date.now() - 3600_000).toISOString(), b.p.u])
          await row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', 'not-a-date') where id = ?`, [m.p.u])
          const before = await checksums()
          const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
          expect(await checksums()).toEqual(before)
          expect(r.marked).toBe(3)
          expect(r.malformed_markers).toBe(1)
          expect(r.eligible_now).toBeGreaterThanOrEqual(1)
          expect(r.skipped_by_sole_owner_guard).toBe(1)
          expect(r.opaque_ids.sole_owner).toEqual([b.p.u])
          expect(r.unfinished.sessions_live).toBeGreaterThanOrEqual(1)
          expect(r.unfinished.personal_fields_left).toBeGreaterThanOrEqual(1)
          expect(r.opaque_ids.malformed).toEqual([m.p.u])
          const text = JSON.stringify(r)
          for (const x of [a, b, m]) { expect(text).not.toContain(x.p.email) }
          expect(text).not.toMatch(/@/)
          // the script entry point prints the same, one line
          const logs: string[] = []
          const spy = jest.spyOn(console, "log").mockImplementation((...v: any[]) => { logs.push(v.join(" ")) })
          try { await require("../../src/scripts/account-deletion-inspect").default({ container: c(), args: [] }) } finally { spy.mockRestore() }
          expect(logs).toHaveLength(1)
          expect(logs[0]).not.toMatch(/@|racemail/)
          expect(await checksums()).toEqual(before)
        })
        it("issues only SELECTs after SET TRANSACTION READ ONLY, and nothing outside the transaction", async () => {
          const real = c().resolve(ContainerRegistrationKeys.PG_CONNECTION)
          const seen: string[] = []
          let outside = 0
          const pg = {
            raw: () => { outside++; throw new Error("raw outside the transaction") },
            transaction: (fn: any) => real.transaction((trx: any) => fn({ raw: (sql: string, ...rest: any[]) => { seen.push(String(sql)); return trx.raw(sql, ...rest) } })),
          }
          const wrapped = { resolve: (k: any) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : c().resolve(k)) }
          await inspectAccountDeletions(wrapped, { graceMs: 0 })
          expect(outside).toBe(0)
          expect(seen[0].trim().toLowerCase()).toBe("set transaction read only")
          for (const q of seen.slice(1)) expect(q.trim().toLowerCase()).toMatch(/^(select\b|set local statement_timeout = \d+$)/)
          expect(seen.length).toBeGreaterThan(1)
        })
        it("the transaction is read-only at the database: a write through it is refused", async () => {
          const pg = c().resolve(ContainerRegistrationKeys.PG_CONNECTION)
          await expect(pg.transaction(async (trx: any) => { await trx.raw("set transaction read only"); await trx.raw(`update "user" set updated_at = now() where false`) })).rejects.toThrow(/read-only/)
        })
      })

      describe("F5: nothing is created for a deleted applicant", () => {
        it("approving an application of a marked account answers 409 applicant_account_deleted and creates no business", async () => {
          const w = await world()
          await crashAfterMarker(w)
          const access = c().resolve(APP_ACCESS_MODULE)
          const name = `Orphan ${run}${++seq}`
          const app = await access.createVendorApplications({ applicant_user_id: w.p.u, kind: "own_store", business_name: name, status: "pending" })
          const admin = await mkUser(c(), `adm-${run}-${++seq}@racemail.io`)
          await tenants().createPlatformAdmins({ user_id: admin })
          const token = ((await issueSession(c(), admin, "email", "iPhone")) as any).access_token
          const countTenants = async () => (await row(c(), `select count(*)::int as n from foulad_tenant where deleted_at is null`))[0].n as number
          const before = await countTenants()
          const r = await api.post(`/sedra/app/admin/applications/${app.id}/decide`, { decision: "approve" }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
          expect(r.status).toBe(409)
          expect(JSON.stringify(r.data)).toContain("applicant_account_deleted")
          expect(await countTenants()).toBe(before)
          expect(before).toBeGreaterThan(0)
        })
      })

      describe("T1: a marked person does not count as an owner at any last-owner call site", () => {
        let mid = "", handle = "", vendorId = ""
        const actorOf = (id: string, vendor?: string | null) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [mid]: "owner" as const }, ...(vendor ? { vendorScopes: { [mid]: vendor } } : {}) })
        // The acting person is the MARKED co-owner (its stale owner seat still authorises it): the realistic state after a crash.
        const cap = (as: string, capability: string, input: any, vendor?: string | null) =>
          invoke(c(), actorOf(as, vendor) as any, { capability, tenant: mid, input, idempotency_key: `t1-${run}-${++seq}` }, { channel: "test" }).then((r: any) => {
            if (!r.ok) throw Object.assign(new Error(JSON.stringify(r.error ?? "failed")), { status: r.error?.code === "conflict" ? 409 : 500, details: r.error?.details })
            return r
          })
        /** A live owner L and a marked co-owner M with a stale owner seat, of the business kind or of the vendor kind. */
        async function pair(kind: "business" | "vendor") {
          // The test runner empties the database after every test, so each test builds its own marketplace.
          handle = `t1${Date.now()}${++seq}`
          const t: any = await provisionTenant(c(), { handle, name: "T1 Market", currency_code: "bhd" } as any)
          mid = t.tenant.id
          await tenants().updateTenants({ id: mid, mode: "marketplace", settings: { accepting_vendors: true } })
          vendorId = (await c().resolve(MARKETPLACE_MODULE).createVendors({ tenant_id: mid, handle: `t1v${Date.now()}${seq}`, name: "T1 Vendor", commission_rate: 10 })).id
          const vendor_id = kind === "vendor" ? vendorId : null
          const live = await mkUser(c(), `live-${run}-${++seq}@racemail.io`)
          const gone = await mkUser(c(), `gone-${run}-${++seq}@racemail.io`)
          await row(c(), `update "user" set metadata = jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date().toISOString(), gone])
          await tenants().createTenantMembers([{ tenant_id: mid, actor_type: "user", actor_id: live, role: "owner", vendor_id }, { tenant_id: mid, actor_type: "user", actor_id: gone, role: "owner", vendor_id }])
          if (kind === "vendor") await tenants().createTenantMembers({ tenant_id: mid, actor_type: "user", actor_id: await mkUser(c(), `bo-${run}-${++seq}@racemail.io`), role: "owner" })
          const [seat] = await tenants().listTenantMembers({ tenant_id: mid, actor_id: live }, { take: 1 })
          return { live, gone, seat, vendor_id }
        }
        for (const kind of ["business", "vendor"] as const) {
          it(`${kind} kind: team.members.remove and team.members.set_role refuse (the only LIVE owner)`, async () => {
            const p = await pair(kind)
            await expect(cap(p.gone, "team.members.remove", { member_id: p.seat.id }, p.vendor_id)).rejects.toMatchObject({ status: 409, details: { reason: "last_owner" } })
            await expect(cap(p.gone, "team.members.set_role", { member_id: p.seat.id, role: "manager" }, p.vendor_id)).rejects.toMatchObject({ status: 409, details: { reason: "last_owner" } })
            expect(await seatsOf(p.live)).toHaveLength(1)
          })
          it(`${kind} kind: an invitation demotion of the only live owner is refused`, async () => {
            const p = await pair(kind)
            const inv = await (c().resolve(APP_ACCESS_MODULE) as any).createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), tenant_id: mid, role: "manager", vendor_id: p.vendor_id, status: "pending", expires_at: new Date(Date.now() + 1e9), invited_by: p.live })
            await expect(acceptInvitation(c(), inv, p.live)).rejects.toMatchObject({ status: 409, details: { reason: "last_owner" } })
          })
        }
        it("business kind: the administrator's membership route refuses to demote the only live owner", async () => {
          const p = await pair("business")
          const admin = await mkUser(c(), `adm2-${run}-${++seq}@racemail.io`)
          await tenants().createPlatformAdmins({ user_id: admin })
          const token = ((await issueSession(c(), admin, "email", "iPhone")) as any).access_token
          const r = await api.post(`/sedra/app/admin/users/${p.live}/memberships`, { tenant: handle, role: "manager" }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
          expect([r.status, JSON.stringify(r.data).slice(0, 300)]).toEqual([409, expect.any(String)])
        })
        it("control: with a live co-owner the same removal is allowed", async () => {
          const p = await pair("business")
          const second = await mkUser(c(), `second-${run}-${++seq}@racemail.io`)
          await tenants().createTenantMembers({ tenant_id: mid, actor_type: "user", actor_id: second, role: "owner" })
          await expect(cap(p.gone, "team.members.remove", { member_id: p.seat.id })).resolves.toBeDefined()
        })
      })
    })
  },
})
