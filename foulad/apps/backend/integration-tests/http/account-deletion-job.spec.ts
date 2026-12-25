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
import { activateOwnedTenant, discardTenant, rollBackVendorApproval, suspendIfOwnerless } from "../../src/lib/foulad/tenant-owner-lock"
import { completeAccountDeletions, MAX_ATTEMPTS } from "../../src/lib/foulad/complete-account-deletions"
import { withTenantOwnerLock } from "../../src/lib/foulad/tenant-owner-lock"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { resolveAddress } from "../../src/lib/foulad/website-address"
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
      // A real database fault for the discard of a half-built business: a trigger that refuses its soft delete (dropped again by the caller).
      const blockDiscard = async () => {
        await row(c(), `create or replace function it_block_discard() returns trigger as $$ begin if new.deleted_at is not null and old.deleted_at is null then raise exception 'discard blocked'; end if; return new; end $$ language plpgsql`)
        await row(c(), `create trigger it_block_discard before update on foulad_tenant for each row execute function it_block_discard()`)
      }
      const unblockDiscard = () => row(c(), `drop trigger if exists it_block_discard on foulad_tenant`)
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
      const marker0 = (u: string, ageMs = 3600_000) => row(c(), `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) where id = ?`, [new Date(Date.now() - ageMs).toISOString(), u])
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

      describe("sixth review round (F1 to F4): ownerless states, personal data, audit row, fairness", () => {
        const EMAIL = "leak.person@racemail.io"
        const person = async () => {
          const email = `owner${Date.now()}${++seq}@sedra-registration-it.dev`
          const [u] = await c().resolve(Modules.USER).createUsers([{ email, first_name: "Owner", metadata: { [PROVEN_EMAIL_KEY]: email } }])
          return { type: "user" as const, id: u.id as string, scopes: "*" as const, platformAdmin: false, memberships: {} } as any
        }
        const register = async (actor: any, name: string, key?: string) => {
          await saveDraft(c(), actor, { business: { name, country: "bh", activities: ["retail_goods"] }, personal: { first_name: "Owner" } } as any).catch(() => undefined)
          return provisionBusiness(c(), actor, key ?? `it-f1-${Date.now()}-${++seq}`, { accept_terms: { accepted: true, version: TERMS_VERSION } } as any)
        }
        const tenantsOf = (u: string) => row(c(), `select id, status, settings from foulad_tenant where deleted_at is null and settings->'onboarding'->>'created_by' = ?`, [u])
        const activeWithoutOwner = () => row(c(), `select t.id from foulad_tenant t where t.deleted_at is null and t.status = 'active' and t.settings->'onboarding'->>'created_by' is not null
          and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)`)
        beforeEach(async () => { await seedCommercialPackages(c()); invalidatePolicy() })

        describe("F1: provisioning", () => {
          const cases: Array<[string, () => jest.SpyInstance]> = [
            // updateTenants call 1 is provisionTenant's own completion stamp (see the N6 test below); 2 is the settings write after it; 3 the activation.
            ["the settings write right after the business is created", () => { const real = tenants().updateTenants.bind(tenants()); let n = 0; return jest.spyOn(tenants(), "updateTenants").mockImplementation(((...a: any[]) => (++n === 2 ? Promise.reject(new Error(`boom ${EMAIL}`)) : (real as any)(...a))) as any) }],
            ["the owner seat", () => jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error(`boom ${EMAIL}`))],
            ["the activation after the seat", () => { const real = tenants().updateTenants.bind(tenants()); let n = 0; return jest.spyOn(tenants(), "updateTenants").mockImplementation(((...a: any[]) => (++n === 3 ? Promise.reject(new Error(`boom ${EMAIL}`)) : (real as any)(...a))) as any) }],
          ]
          for (const [name, inject] of cases) {
            it(`an error (not a deletion) at ${name}: never an active business without an owner; the application stores a class only; the retry reuses the same business`, async () => {
              const actor = await person()
              const key = `it-f1-${Date.now()}-${++seq}`
              const spy = inject()
              const errs = jest.spyOn(console, "error").mockImplementation(() => undefined)
              let err: any
              try { err = await register(actor, `F1 Shop ${run}${seq}`, key).catch((e: any) => e) } finally { spy.mockRestore() }
              expect(err?.details?.reason ?? err?.message).toBeTruthy()
              expect(JSON.stringify(err?.details ?? {}) + String(err?.message)).not.toContain(EMAIL)
              expect(await activeWithoutOwner()).toHaveLength(0)
              const [app] = await row(c(), `select status, error from foulad_onboarding_application where user_id = ?`, [actor.id])
              expect(app.status).toBe("failed")
              expect(JSON.stringify(app.error)).not.toContain(EMAIL)
              expect(JSON.stringify(errs.mock.calls)).not.toContain(EMAIL)
              errs.mockRestore()
              // The retry (same Idempotency-Key) finishes the SAME business: one business, active, with its owner.
              const r: any = await register(actor, `F1 Shop ${run}${seq}`, key)
              expect(r.status).toBe("provisioned")
              const ts = await tenantsOf(actor.id)
              expect(ts).toHaveLength(1)
              expect(ts[0].status).toBe("active")
              expect((ts[0].settings as any).pending_owner).toBeFalsy()
              expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and role = 'owner' and deleted_at is null`, [ts[0].id, actor.id])).toHaveLength(1)
            })
          }

          it("N6: a failure INSIDE provisionTenant: the half-built business is discarded and the retry (same key) builds a complete one; it never activates a half-built business", async () => {
            const actor = await person()
            const key = `it-n6-${Date.now()}-${++seq}`
            const spy = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error(`boom ${EMAIL}`))   // provisionTenant's own completion stamp
            try { await register(actor, `N6 Shop ${run}${seq}`, key).catch(() => undefined) } finally { spy.mockRestore() }
            expect(await activeWithoutOwner()).toHaveLength(0)
            expect(await row(c(), `select 1 from foulad_tenant where deleted_at is null and settings->>'pending_owner' = 'true' and not coalesce((settings->>'infra_complete')::boolean, false)`)).toHaveLength(0)
            const r: any = await register(actor, `N6 Shop ${run}${seq}`, key)
            expect(r.status).toBe("provisioned")
            const ts = await tenantsOf(actor.id)
            expect(ts).toHaveLength(1)
            expect(ts[0].status).toBe("active")
            expect((ts[0].settings as any).infra_complete).toBe(true)
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and role = 'owner' and deleted_at is null`, [ts[0].id, actor.id])).toHaveLength(1)
          })

          it("N6b: a half-built business that cannot be discarded stays suspended, is refused (business_setup_incomplete) with or without a seat, and the inspection lists it", async () => {
            const actor = await person()
            const key = `it-n6b-${Date.now()}-${++seq}`
            const upd = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error("boom"))
            await blockDiscard()
            let err: any
            try {
              try { await register(actor, `N6b Shop ${run}${seq}`, key).catch(() => undefined) } finally { upd.mockRestore() }
              err = await register(actor, `N6b Shop ${run}${seq}`, key).catch((e: any) => e)
            } finally { await unblockDiscard() }
            expect(err?.details?.reason).toBe("business_setup_incomplete")
            expect(await activeWithoutOwner()).toHaveLength(0)
            const ts = await row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'pending_owner' = 'true'`)
            expect(ts).toHaveLength(1)
            expect(ts[0].status).toBe("suspended")
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and deleted_at is null`, [ts[0].id])).toHaveLength(0)
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.opaque_ids.incomplete_tenants).toEqual([ts[0].id])
            // Even WITH a seat (written by hand, as an older build did) it is still listed.
            await row(c(), `insert into foulad_tenant_member (id, tenant_id, actor_type, actor_id, role, created_at, updated_at) values ('tm_n6b', ?, 'user', ?, 'owner', now(), now())`, [ts[0].id, actor.id])
            const r2: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r2.ownerless.opaque_ids.incomplete_tenants).toEqual([ts[0].id])
          })

          it("N6c: a business left incomplete AND not discarded by the failing call (a crash) is discarded by the retry, which then builds a complete one", async () => {
            const actor = await person()
            const key = `it-n6c-${Date.now()}-${++seq}`
            const upd = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error("boom"))
            await blockDiscard()
            try { await register(actor, `N6c Shop ${run}${seq}`, key).catch(() => undefined) } finally { upd.mockRestore(); await unblockDiscard() }
            expect(await row(c(), `select 1 from foulad_tenant where deleted_at is null and settings->>'pending_owner' = 'true' and not coalesce((settings->>'infra_complete')::boolean, false)`)).toHaveLength(1)
            const r: any = await register(actor, `N6c Shop ${run}${seq}`, key)
            expect(r.status).toBe("provisioned")
            const ts = await tenantsOf(actor.id)
            expect(ts.map((t: any) => t.status)).toEqual(["active"])
            expect(await row(c(), `select 1 from foulad_tenant where deleted_at is null and settings->>'pending_owner' = 'true'`)).toHaveLength(0)
          })

          it("N7: another applicant's pending business at the same handle is never suspended or activated by a collision", async () => {
            const a = await person(), b = await person()
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("boom"))
            try { await register(a, `N7 Same Name ${run}`).catch(() => undefined) } finally { spy.mockRestore() }
            const [ta] = await tenantsOf(a.id)
            const before = JSON.stringify([ta.status, ta.settings])
            // B reserves the same handle by hand (a stale reservation) and retries into A's pending business.
            await saveDraft(c(), b, { business: { name: `N7 Same Name ${run}`, country: "bh", activities: ["retail_goods"] }, personal: { first_name: "Owner" } } as any)
            await row(c(), `update foulad_onboarding_application set data = jsonb_set(data, '{reserved_handle}', to_jsonb(?::text)) where user_id = ?`, [(await row(c(), `select handle from foulad_tenant where id = ?`, [ta.id]))[0].handle, b.id])
            const err: any = await provisionBusiness(c(), b, `it-n7-${Date.now()}-${++seq}`, { accept_terms: { accepted: true, version: TERMS_VERSION } } as any).catch((e: any) => e)
            expect(err?.details?.reason).toBe("handle_collision")
            const [after] = await tenantsOf(a.id)
            expect(JSON.stringify([after.status, after.settings])).toBe(before)
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and deleted_at is null`, [ta.id])).toHaveLength(0)
          })

          it("a crash (the failure handler itself fails): the business stays suspended and pending an owner, and the inspection reports it", async () => {
            const actor = await person()
            const seat = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("process died"))
            const s = c().resolve(require("../../src/modules/onboarding").ONBOARDING_MODULE)
            const real = s.updateOnboardingApplications.bind(s)
            const failed = jest.spyOn(s, "updateOnboardingApplications").mockImplementation(((arg: any) => (arg?.status === "failed" ? Promise.reject(new Error("process died")) : (real as any)(arg))) as any)
            try { await register(actor, `F1 Crash ${run}${seq}`).catch(() => undefined) } finally { seat.mockRestore(); failed.mockRestore() }
            expect(await activeWithoutOwner()).toHaveLength(0)
            const ts = await tenantsOf(actor.id)
            expect(ts).toHaveLength(1)
            expect([ts[0].status, (ts[0].settings as any).pending_owner]).toEqual(["suspended", true])
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.suspended_pending_owner_tenants).toBe(1)
            expect(r.ownerless.active_self_service_tenants).toBe(0)
          })

          it("a rollback that fails is visible (log and audit, class only) and idempotent when it works", async () => {
            const t: any = await provisionTenant(c(), { handle: `f1own${Date.now()}${++seq}`, name: "F1 Ownerless" } as any)   // created active, no seat (older state)
            const logger = c().resolve("logger")
            const lines: string[] = []
            const le = jest.spyOn(logger, "error").mockImplementation((...a: any[]) => { lines.push(a.join(" ")) })
            const upd = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(Object.assign(new Error(`db said ${EMAIL}`), { code: "XX000" }))
            try { expect(await suspendIfOwnerless(c(), t.tenant.id, "test")).toBe(false) } finally { upd.mockRestore(); le.mockRestore() }
            expect(lines.join("\n")).toContain(t.tenant.id)
            expect(lines.join("\n")).not.toContain(EMAIL)
            const audits = await row(c(), `select input_redacted, error from foulad_audit_log where capability = 'onboarding.ownerless_rollback_failed' and tenant_id = ?`, [t.tenant.id])
            expect(audits).toHaveLength(1)
            expect(JSON.stringify(audits)).not.toContain(EMAIL)
            expect(await suspendIfOwnerless(c(), t.tenant.id, "test")).toBe(true)
            const calls = jest.spyOn(tenants(), "updateTenants")
            try { expect(await suspendIfOwnerless(c(), t.tenant.id, "test")).toBe(true); expect(calls).not.toHaveBeenCalled() } finally { calls.mockRestore() }
          })
        })

        describe("F1: application approval", () => {
          async function approval(kind: "own_store" | "marketplace_vendor", target?: string, nameOverride?: string) {
            const applicant = await person()
            const access = c().resolve(APP_ACCESS_MODULE)
            const name = nameOverride ?? `F1 Approve ${run}${++seq}`
            const app = await access.createVendorApplications({ applicant_user_id: applicant.id, applicant_email: EMAIL, kind, business_name: name, ...(target ? { target_tenant_id: target } : {}), status: "pending" })
            const admin = await mkUser(c(), `adm-${run}-${++seq}@racemail.io`)
            await tenants().createPlatformAdmins({ user_id: admin })
            const token = ((await issueSession(c(), admin, "email", "iPhone")) as any).access_token
            const decide = (extra: any = {}, headers: any = {}) => api.post(`/sedra/app/admin/applications/${app.id}/decide`, { decision: "approve", ...extra }, { headers: { authorization: `Bearer ${token}`, ...headers }, validateStatus: () => true })
            return { applicant, app, name, decide, token }
          }
          it("own store: a seat error (not a deletion) leaves a suspended business, the retry reuses it (no second business), and the response and logs carry no message text", async () => {
            const { applicant, app, decide } = await approval("own_store")
            const errs = jest.spyOn(console, "error").mockImplementation(() => undefined)
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error(`boom ${EMAIL}`))
            let r: any
            try { r = await decide() } finally { spy.mockRestore() }
            expect([r.status, JSON.stringify(r.data).includes("approval_failed")]).toEqual([409, true])
            expect(JSON.stringify(r.data)).not.toContain(EMAIL)
            expect(JSON.stringify(errs.mock.calls)).not.toContain(EMAIL)
            errs.mockRestore()
            const mine = () => row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(await mine()).toEqual([expect.objectContaining({ status: "suspended" })])
            const r2 = await decide()
            expect(r2.status).toBe(200)
            const after = await mine()
            expect(after).toHaveLength(1)
            expect(after[0].status).toBe("active")
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and role = 'owner' and deleted_at is null`, [after[0].id, applicant.id])).toHaveLength(1)
          })

          it("N1: an error AFTER the business exists (the application update) is a stable retryable 409 with no message text in the response or logs", async () => {
            const { app, decide } = await approval("own_store")
            const errs = jest.spyOn(console, "error").mockImplementation(() => undefined)
            // The decision write is a plain SQL statement now (fenced by the claim): the fault is a database error on it (a trigger carrying the e-mail in its message).
            await row(c(), `create or replace function it_block_decision() returns trigger as $$ begin if new.status = 'approved' then raise exception 'boom ${EMAIL}'; end if; return new; end $$ language plpgsql`)
            await row(c(), `create trigger it_block_decision before update on foulad_vendor_application for each row execute function it_block_decision()`)
            let r: any
            try { r = await decide() } finally { await row(c(), `drop trigger if exists it_block_decision on foulad_vendor_application`) }
            expect([r.status, JSON.stringify(r.data).includes("approval_failed")]).toEqual([409, true])
            expect(JSON.stringify(r.data)).not.toContain(EMAIL)
            expect(JSON.stringify(errs.mock.calls)).not.toContain(EMAIL)
            errs.mockRestore()
            // N2: the business and its seat already exist: the retry continues (idempotent seat) and completes
            const r2 = await decide()
            expect(r2.status).toBe(200)
            const ts = await row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(ts).toHaveLength(1)
            expect(ts[0].status).toBe("active")
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_type = 'user' and deleted_at is null`, [ts[0].id])).toHaveLength(1)
          })

          it("N2: a crash after the seat was written (activation fails): the retry continues to the activation instead of a dead end", async () => {
            const { decide, app } = await approval("own_store")
            const real = tenants().updateTenants.bind(tenants())
            let n = 0
            const spy = jest.spyOn(tenants(), "updateTenants").mockImplementation(((...a: any[]) => ((a[0] as any)?.status === "active" && ++n === 1 ? Promise.reject(new Error("boom")) : (real as any)(...a))) as any)
            let r1: any
            try { r1 = await decide() } finally { spy.mockRestore() }
            expect(r1.status).toBe(409)
            const r2 = await decide()
            expect(r2.status).toBe(200)
            expect((await row(c(), `select status from foulad_tenant where settings->>'approval_application_id' = ?`, [app.id]))[0].status).toBe("active")
          })

          async function market() {
            const t: any = await provisionTenant(c(), { handle: `f1m${Date.now()}${++seq}`, name: "F1 Market" } as any)
            await tenants().updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
            return t.tenant.id as string
          }
          const vendorsOf = (tid: string, name: string) => row(c(), `select id, status from foulad_vendor where tenant_id = ? and name = ? and deleted_at is null`, [tid, name])
          it("vendor: a seat error removes the new vendor (nothing active without a seat)", async () => {
            const tid = await market()
            const { applicant, name, decide } = await approval("marketplace_vendor", tid)
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error(`boom ${EMAIL}`))
            let r: any
            try { r = await decide() } finally { spy.mockRestore() }
            expect(r.status).toBe(409)
            expect(await vendorsOf(tid, name)).toHaveLength(0)
            expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [applicant.id])).toHaveLength(0)
            const ok = await decide()
            expect(ok.status).toBe(200)
            expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["active"])
          })
          it("vendor: when the removal fails as well the vendor stays SUSPENDED, the failure is audited, and the inspection counts it", async () => {
            const tid = await market()
            const { name, decide } = await approval("marketplace_vendor", tid)
            const seat = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("boom"))
            const del = jest.spyOn(c().resolve(MARKETPLACE_MODULE), "deleteVendors").mockRejectedValueOnce(new Error(`db said ${EMAIL}`))
            try { await decide() } finally { seat.mockRestore(); del.mockRestore() }
            expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["suspended"])
            const audits = await row(c(), `select input_redacted from foulad_audit_log where capability = 'onboarding.ownerless_rollback_failed' and tenant_id = ?`, [tid])
            expect(audits).toHaveLength(1)
            expect(JSON.stringify(audits)).not.toContain(EMAIL)
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.suspended_pending_owner_vendors).toBe(1)
            expect(r.ownerless.active_vendors).toBe(0)
          })
          it("N3: the vendor ACTIVATION fails after the seat was written: the seat is removed with the vendor (never a dangling seat), and the retry completes", async () => {
            const tid = await market()
            const { applicant, name, decide } = await approval("marketplace_vendor", tid)
            const mk = c().resolve(MARKETPLACE_MODULE)
            const spy = jest.spyOn(mk, "updateVendors").mockRejectedValueOnce(new Error(`boom ${EMAIL}`))
            let r: any
            try { r = await decide() } finally { spy.mockRestore() }
            expect(r.status).toBe(409)
            expect(await vendorsOf(tid, name)).toHaveLength(0)
            expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and deleted_at is null`, [applicant.id])).toHaveLength(0)
            const ok = await decide()
            expect(ok.status).toBe(200)
            expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["active"])
            expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and vendor_id is not null and deleted_at is null`, [applicant.id])).toHaveLength(1)
          })
          it("N3/N4: when the seat cannot be removed either, vendor and seat both stay (suspended, not dangling) and the retry REUSES them", async () => {
            const tid = await market()
            const { applicant, name, decide } = await approval("marketplace_vendor", tid)
            const mk = c().resolve(MARKETPLACE_MODULE)
            const act = jest.spyOn(mk, "updateVendors").mockRejectedValueOnce(new Error("boom"))
            const del = jest.spyOn(tenants(), "deleteTenantMembers").mockRejectedValueOnce(new Error("db"))
            try { await decide() } finally { act.mockRestore(); del.mockRestore() }
            const first = await vendorsOf(tid, name)
            expect(first.map((v: any) => v.status)).toEqual(["suspended"])
            expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and vendor_id = ? and deleted_at is null`, [applicant.id, first[0].id])).toHaveLength(1)
            const ins: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(ins.ownerless.dangling_vendor_seats).toBe(0)
            const ok = await decide()
            expect(ok.status).toBe(200)
            const after = await vendorsOf(tid, name)
            expect(after).toHaveLength(1)
            expect([after[0].id, after[0].status]).toEqual([first[0].id, "active"])
          })
          it("N4: a process death after the vendor was created (nothing rolled back): the retry reuses that vendor, not a second one", async () => {
            const tid = await market()
            const { name, decide } = await approval("marketplace_vendor", tid)
            const mk = c().resolve(MARKETPLACE_MODULE)
            const seat = jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("died"))
            const del = jest.spyOn(mk, "deleteVendors").mockRejectedValueOnce(new Error("died"))
            try { await decide() } finally { seat.mockRestore(); del.mockRestore() }
            const first = await vendorsOf(tid, name)
            expect(first.map((v: any) => v.status)).toEqual(["suspended"])
            const ins: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(ins.ownerless.opaque_ids.pending_vendors).toEqual([first[0].id])
            const ok = await decide()
            expect(ok.status).toBe(200)
            const after = await vendorsOf(tid, name)
            expect(after.map((v: any) => [v.id, v.status])).toEqual([[first[0].id, "active"]])
          })
          // B1: several callers approve ONE application at the same time. A poller samples at every instant (about 1 ms, one SQL statement = one snapshot)
          // for the two states that must never be visible: an ACTIVE vendor/business without a person seat, and a seat on a missing vendor.
          function watcher(sql: string, args: any[]) {
            let stop = false
            const hits: any[] = []
            const done = (async () => { while (!stop) { hits.push(...(await row(c(), sql, args))); await new Promise((r) => setTimeout(r, 1)) } })()
            return async () => { stop = true; await done; return hits }
          }
          const VENDOR_VIOLATIONS = `select v.id from foulad_vendor v where v.tenant_id = ? and v.deleted_at is null and v.status = 'active'
            and not exists (select 1 from foulad_tenant_member m where m.vendor_id = v.id and m.actor_type = 'user' and m.deleted_at is null)
            union all select m.id from foulad_tenant_member m where m.tenant_id = ? and m.vendor_id is not null and m.deleted_at is null
            and not exists (select 1 from foulad_vendor v where v.id = m.vendor_id and v.deleted_at is null)`
          async function converge(decide: () => Promise<any>, appId: string) {
            for (let i = 0; i < 6; i++) {
              const [a] = await row(c(), `select status from foulad_vendor_application where id = ?`, [appId])
              if (a.status === "approved") return
              await decide()
            }
          }
          for (const callers of [3, 8]) {
            for (const fault of ["none", "seat", "activation"] as const) {
              it(`B1: ${callers} parallel approvals of ONE vendor application (${fault === "none" ? "no fault" : `${fault} fault in one caller`}), 25 rounds: never an active vendor without a seat or a seat on a missing vendor, exactly one vendor and one seat at the end`, async () => {
                const tid = await market()
                for (let round = 0; round < 25; round++) {
                  const { applicant, app, name, decide } = await approval("marketplace_vendor", tid)
                  const stop = watcher(VENDOR_VIOLATIONS, [tid, tid])
                  const mk = c().resolve(MARKETPLACE_MODULE)
                  const spies: any[] = []
                  if (fault === "seat") spies.push(jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("boom")))
                  if (fault === "activation") spies.push(jest.spyOn(mk, "updateVendors").mockRejectedValueOnce(new Error("boom")))
                  try { await Promise.all(Array.from({ length: callers }, () => decide())) } finally { spies.forEach((x) => x.mockRestore()) }
                  await converge(decide, app.id)
                  const hits = await stop()
                  expect(hits).toEqual([])
                  expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["active"])
                  expect(await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and tenant_id = ? and vendor_id is not null and deleted_at is null`, [applicant.id, tid])).toHaveLength(1)
                  expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("approved")
                }
              }, 300_000)
            }
          }
          for (const fault of ["none", "seat"] as const) {
            it(`B1: 3 parallel approvals of ONE own-store application (${fault === "none" ? "no fault" : "seat fault in one caller"}), 25 rounds: never an active business without a seat; exactly one business and one owner seat`, async () => {
              for (let round = 0; round < 25; round++) {
                const { applicant, app, decide } = await approval("own_store")
                const stop = watcher(`select t.id from foulad_tenant t where t.deleted_at is null and t.status = 'active' and t.settings->>'approval_application_id' = ?
                  and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)`, [app.id])
                const spies: any[] = []
                if (fault === "seat") spies.push(jest.spyOn(tenants(), "createTenantMembers").mockRejectedValueOnce(new Error("boom")))
                try { await Promise.all([decide(), decide(), decide()]) } finally { spies.forEach((x) => x.mockRestore()) }
                await converge(decide, app.id)
                expect(await stop()).toEqual([])
                const ts = await row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
                expect(ts.map((t: any) => t.status)).toEqual(["active"])
                expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and role = 'owner' and deleted_at is null`, [ts[0].id, applicant.id])).toHaveLength(1)
              }
            }, 600_000)
          }
          it("N-a: own-store approval, a failure INSIDE provisionTenant: the half-built business is discarded, the retry builds a complete one with its owner", async () => {
            const { applicant, app, decide } = await approval("own_store")
            const spy = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error("boom"))
            let r1: any
            try { r1 = await decide() } finally { spy.mockRestore() }
            expect(r1.status).toBe(409)
            expect(await row(c(), `select 1 from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])).toHaveLength(0)
            const r2 = await decide()
            expect(r2.status).toBe(200)
            const ts = await row(c(), `select id, status, settings from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(ts.map((t: any) => [t.status, t.settings.infra_complete])).toEqual([["active", true]])
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and role = 'owner' and deleted_at is null`, [ts[0].id, applicant.id])).toHaveLength(1)
          })
          it("N-a: when the half-built business cannot be discarded, every retry is refused BEFORE a seat is written (business_setup_incomplete), and the inspection lists it", async () => {
            const { app, decide } = await approval("own_store")
            const upd = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error("boom"))
            await blockDiscard()
            try {
              await decide()
              for (let i = 0; i < 2; i++) {
                const r = await decide()
                expect([r.status, JSON.stringify(r.data).includes("business_setup_incomplete")]).toEqual([409, true])
              }
            } finally { upd.mockRestore(); await unblockDiscard() }
            const ts = await row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(ts.map((t: any) => t.status)).toEqual(["suspended"])
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and deleted_at is null`, [ts[0].id])).toHaveLength(0)
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.opaque_ids.incomplete_tenants).toEqual([ts[0].id])
          })
          it("N-c: a business that carries ANOTHER application is never seated for this applicant (deterministic replay: the route's own handle check misses)", async () => {
            const first = await approval("own_store")
            expect((await first.decide()).status).toBe(200)
            const [ta] = await row(c(), `select id, handle from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [first.app.id])
            const second = await approval("own_store")
            const real = tenants().listTenants.bind(tenants())
            const spy = jest.spyOn(tenants(), "listTenants").mockImplementationOnce((async () => []) as any)
            let r: any
            try { r = await second.decide({ handle: ta.handle }) } finally { spy.mockRestore() }
            expect([r.status, JSON.stringify(r.data).includes("business_collision")]).toEqual([409, true])
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and actor_id = ? and deleted_at is null`, [ta.id, second.applicant.id])).toHaveLength(0)
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [second.app.id]))[0].status).toBe("pending")
            void real
          })
          it("N-d: a failure AFTER the decision is committed (audit, notifications) never reports the approved application as failed: 200 with notices_pending", async () => {
            const { app, decide } = await approval("own_store")
            const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
            const real = gov.createAuditLogs.bind(gov)
            const spy = jest.spyOn(gov, "createAuditLogs").mockImplementation(((...a: any[]) => ((a[0] as any)?.capability === "platform.applications.decide" ? Promise.reject(new Error(`boom ${EMAIL}`)) : (real as any)(...a))) as any)
            let r: any
            try { r = await decide() } finally { spy.mockRestore() }
            expect(r.status).toBe(200)
            expect(r.data.notices_pending).toBe(true)
            expect(r.data.application.status).toBe("approved")
            expect(JSON.stringify(r.data)).not.toContain("boom")
            // The failure is DURABLE (marker on the application, counted by the inspection), never silently lost.
            expect((await row(c(), `select result->'notices_pending' as p from foulad_vendor_application where id = ?`, [app.id]))[0].p).toEqual(["audit"])
            expect((await inspectAccountDeletions(c(), { graceMs: 0 }) as any).ownerless.opaque_ids.application_notices_pending).toEqual([app.id])
            expect(await row(c(), `select 1 from foulad_audit_log where capability = 'platform.applications.decide' and input_redacted->>'application_id' = ?`, [app.id])).toHaveLength(0)
            // A repeated approve completes the missing step ONCE (changed from the earlier assertion that a second approve is a 409: that
            // answer is what lost the audit row for good), then it is a plain 409 again.
            const again = await decide()
            expect([again.status, again.data.notices_pending]).toEqual([200, undefined])
            expect(await row(c(), `select 1 from foulad_audit_log where capability = 'platform.applications.decide' and input_redacted->>'application_id' = ?`, [app.id])).toHaveLength(1)
            expect((await row(c(), `select 1 from foulad_vendor_application where id = ? and jsonb_exists(coalesce(result, '{}'::jsonb), 'notices_pending')`, [app.id]))).toHaveLength(0)
            expect((await decide()).status).toBe(409)
            expect((await inspectAccountDeletions(c(), { graceMs: 0 }) as any).ownerless.applications_notices_pending).toBe(0)
          })
          it("N-e: activateOwnedTenant refuses a business whose infrastructure is incomplete or that has no owner seat, and leaves it suspended", async () => {
            const t: any = await provisionTenant(c(), { handle: `ne${Date.now()}${++seq}`, name: "N-e", status: "suspended", settings: { pending_owner: true } } as any)
            await tenants().updateTenants({ id: t.tenant.id, settings: { ...(t.tenant.settings ?? {}), infra_complete: false } })
            await expect(activateOwnedTenant(c(), t.tenant.id)).rejects.toMatchObject({ details: { reason: "business_setup_incomplete" } })
            await tenants().updateTenants({ id: t.tenant.id, settings: { ...(t.tenant.settings ?? {}), infra_complete: true } })
            await expect(activateOwnedTenant(c(), t.tenant.id)).rejects.toMatchObject({ details: { reason: "owner_seat_missing" } })
            expect((await row(c(), `select status from foulad_tenant where id = ?`, [t.tenant.id]))[0].status).toBe("suspended")
          })
          // B2: no database connection is held across an approval. DISTINCT applications approved at the same time on a small pool all finish
          // quickly, and an unrelated query on the same pool is not delayed.
          for (const [n, pool] of [[3, 3], [4, 4], [6, 5]] as const) {
            it(`B2: ${n} DISTINCT vendor approvals in parallel on a pool of ${pool} connections all complete fast and the pool stays usable`, async () => {
              const tid = await market()
              const apps = await Promise.all(Array.from({ length: n }, () => approval("marketplace_vendor", tid)))
              const real = c().resolve(ContainerRegistrationKeys.PG_CONNECTION)
              const small = require("knex")({ client: "pg", connection: real.client.config.connection, pool: { min: 0, max: pool, acquireTimeoutMillis: 8000 } })
              const { asValue } = require("awilix")
              c().register({ [ContainerRegistrationKeys.PG_CONNECTION]: asValue(small) })
              try {
                const started = Date.now()
                let probe = 0
                const probing = (async () => { for (let i = 0; i < 5; i++) { const t0 = Date.now(); await small.raw("select 1"); probe = Math.max(probe, Date.now() - t0); await new Promise((r) => setTimeout(r, 20)) } })()
                const results = await Promise.all(apps.map((a) => a.decide()))
                await probing
                expect(results.map((r: any) => r.status)).toEqual(Array(n).fill(200))
                expect(Date.now() - started).toBeLessThan(15_000)
                expect(probe).toBeLessThan(4000)
              } finally {
                c().register({ [ContainerRegistrationKeys.PG_CONNECTION]: asValue(real) })
                await small.destroy()
              }
              for (const a of apps) expect((await vendorsOf(tid, a.name)).map((v: any) => v.status)).toEqual(["active"])
            }, 120_000)
          }

          // N-8: the rollback scope, independent of any claim or lock (a single caller): an ADOPTED vendor and a seat that already existed are
          // never deleted by the failing call; an ACTIVE vendor is never removed.
          it("N-8: a failing call that ADOPTED an earlier vendor and its seat removes neither (no lock involved), and the retry completes", async () => {
            const tid = await market()
            const { applicant, app, name, decide } = await approval("marketplace_vendor", tid)
            const mk = c().resolve(MARKETPLACE_MODULE)
            const v = await mk.createVendors({ tenant_id: tid, handle: `adopt${Date.now()}${++seq}`, name, commission_rate: 10, status: "suspended", metadata: { pending_owner: true, approval_application_id: app.id } } as any)
            const seat = await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: applicant.id, role: "owner", vendor_id: v.id } as any)
            const spy = jest.spyOn(mk, "updateVendors").mockRejectedValueOnce(new Error("boom"))
            let r: any
            try { r = await decide() } finally { spy.mockRestore() }
            expect(r.status).toBe(409)
            expect((await vendorsOf(tid, name)).map((x: any) => x.id)).toEqual([v.id])
            expect(await row(c(), `select 1 from foulad_tenant_member where id = ? and deleted_at is null`, [seat.id])).toHaveLength(1)
            expect((await decide()).status).toBe(200)
            expect((await vendorsOf(tid, name)).map((x: any) => x.status)).toEqual(["active"])
          })
          it("N-8: rollBackVendorApproval never touches an ACTIVE vendor or its seat, whatever it was told it created", async () => {
            const tid = await market()
            const { applicant, name, decide } = await approval("marketplace_vendor", tid)
            expect((await decide()).status).toBe(200)
            const [v] = await vendorsOf(tid, name)
            const [seat] = await row(c(), `select id from foulad_tenant_member where actor_id = ? and vendor_id = ? and deleted_at is null`, [applicant.id, v.id])
            expect(await rollBackVendorApproval(c(), { vendorId: v.id, tenantId: tid, seatId: seat.id, vendorCreated: true })).toBe(false)
            expect((await vendorsOf(tid, name)).map((x: any) => x.status)).toEqual(["active"])
            expect(await row(c(), `select 1 from foulad_tenant_member where id = ? and deleted_at is null`, [seat.id])).toHaveLength(1)
          })

          // N-3 / N-2: the discard is ONE conditional statement.
          it("N-3: discardTenant never discards a business that is active, has a seat or has its infrastructure stamp; it discards a pending, seatless, incomplete one and releases its address", async () => {
            const mk = async (settings: any = {}) => {
              const t: any = await provisionTenant(c(), { handle: `disc${Date.now()}${++seq}`, name: "Disc", status: "suspended", settings: { pending_owner: true } } as any)
              await tenants().updateTenants({ id: t.tenant.id, settings: { ...(t.tenant.settings ?? {}), infra_complete: false, ...settings } })
              return t.tenant.id as string
            }
            const gone = async (id: string) => (await row(c(), `select deleted_at from foulad_tenant where id = ?`, [id]))[0].deleted_at !== null
            const active = await mk(); await tenants().updateTenants({ id: active, status: "active" })   // activated by an operator
            expect([await discardTenant(c(), active), await gone(active)]).toEqual([false, false])
            const seated = await mk(); await tenants().createTenantMembers({ tenant_id: seated, actor_type: "user", actor_id: "user_it_disc", role: "owner" } as any)
            expect([await discardTenant(c(), seated), await gone(seated)]).toEqual([false, false])
            const complete = await mk({ infra_complete: true })
            expect([await discardTenant(c(), complete), await gone(complete)]).toEqual([false, false])
            const ok = await mk()
            const [site] = await row(c(), `select address from foulad_website where tenant_id = ? and deleted_at is null`, [ok])
            expect(site?.address).toBeTruthy()
            expect(await resolveAddress(c(), site.address)).toMatchObject({ tenantId: ok })
            expect([await discardTenant(c(), ok), await gone(ok)]).toEqual([true, true])
            // N-4: the public address no longer resolves (404, not a 500), and a rebuilt business gets the plain address again.
            expect(await resolveAddress(c(), site.address)).toBeNull()
            const res = await api.get(`/sedra/sites/resolve?address=${site.address}`, { validateStatus: () => true })
            expect(res.status).toBe(404)
            const [t2] = await row(c(), `select handle from foulad_tenant where id = ?`, [ok])
            const rebuilt: any = await provisionTenant(c(), { handle: t2.handle, name: "Disc", status: "suspended", settings: { pending_owner: true } } as any)
            expect((await row(c(), `select address from foulad_website where tenant_id = ? and deleted_at is null`, [rebuilt.tenant.id]))[0].address).toBe(site.address)
          })

          // F-1 to F-4 (claim fencing, durable markers, rejected applications, applicant projection).
          const decisionAudits = (id: string) => row(c(), `select 1 from foulad_audit_log where capability = 'platform.applications.decide' and input_redacted->>'application_id' = ?`, [id])
          const backdateClaim = (id: string) => row(c(), `update foulad_vendor_application set result = jsonb_set(result, '{approval_claim,at}', to_jsonb((now() - interval '10 minutes')::text)) where id = ?`, [id])
          it("F-1: a caller whose claim EXPIRED (taken over by a later decision) never overwrites that decision or audits twice; the application stays rejected", async () => {
            const tid = await market()
            const { app, name, decide } = await approval("marketplace_vendor", tid)
            const real = tenants().createTenantMembers.bind(tenants())
            let open!: () => void
            const gate = new Promise<void>((r) => { open = r })
            let hit!: () => void
            const hitP = new Promise<void>((r) => { hit = r })
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              await backdateClaim(app.id)
              const second = await decide({ decision: "reject" })
              expect(second.status).toBe(200)
              open()
              const r1 = await first
              expect([r1.status, JSON.stringify(r1.data).includes("application_changed")]).toEqual([409, true])
            } finally { open(); spy.mockRestore() }
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("rejected")
            expect(await decisionAudits(app.id)).toHaveLength(1)
            // F-2: what the slow caller created is suspended again and listed as pending an owner (a rejected applicant holds no live vendor).
            const vs = await row(c(), `select status, metadata from foulad_vendor where tenant_id = ? and name = ? and deleted_at is null`, [tid, name])
            expect(vs.map((v: any) => [v.status, v.metadata.pending_owner])).toEqual([["suspended", true]])
            // M-2: and the seat the slow caller itself created is removed, so the rejected applicant holds no seat.
            expect(await row(c(), `select 1 from foulad_tenant_member where tenant_id = ? and vendor_id is not null and deleted_at is null`, [tid])).toHaveLength(0)
          })
          it("F-2: the same for an own-store application: the slow caller's business is suspended again when the application ended rejected", async () => {
            const { app, decide } = await approval("own_store")
            const real = tenants().createTenantMembers.bind(tenants())
            let open!: () => void
            const gate = new Promise<void>((r) => { open = r })
            let hit!: () => void
            const hitP = new Promise<void>((r) => { hit = r })
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              await backdateClaim(app.id)
              expect((await decide({ decision: "reject" })).status).toBe(200)
              open()
              expect((await first).status).toBe(409)
            } finally { open(); spy.mockRestore() }
            const ts = await row(c(), `select status, settings from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(ts.map((t: any) => [t.status, t.settings.pending_owner])).toEqual([["suspended", true]])
            expect(await row(c(), `select 1 from foulad_tenant_member m join foulad_tenant t on t.id = m.tenant_id where t.settings->>'approval_application_id' = ? and m.deleted_at is null`, [app.id])).toHaveLength(0)
          })
          // B-1: the undo SUSPENDS FIRST and only then removes its own seat: at no instant is the object ACTIVE without a person seat, whatever the ending.
          const OWN_STORE_VIOLATIONS = `select t.id from foulad_tenant t where t.deleted_at is null and t.status = 'active' and t.settings->>'approval_application_id' = ?
            and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)`
          async function staleEnding(kind: "own_store" | "marketplace_vendor", ending: "reject" | "withdraw", rounds: number, fault?: "suspend") {
            const tid = kind === "marketplace_vendor" ? await market() : undefined
            const out: any[] = []
            for (let round = 0; round < rounds; round++) {
              const { applicant, app, decide } = await approval(kind, tid)
              const token = ((await issueSession(c(), applicant.id, "email", "iPhone")) as any).access_token
              const real = tenants().createTenantMembers.bind(tenants())
              let open!: () => void
              const gate = new Promise<void>((r) => { open = r })
              let hit!: () => void
              const hitP = new Promise<void>((r) => { hit = r })
              const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
              const stop = kind === "marketplace_vendor" ? watcher(VENDOR_VIOLATIONS, [tid, tid]) : watcher(OWN_STORE_VIOLATIONS, [app.id])
              let first: Promise<any>
              let r1: any
              try {
                first = decide()
                await hitP
                await backdateClaim(app.id)
                if (ending === "reject") expect((await decide({ decision: "reject" })).status).toBe(200)
                else expect((await api.post(`/sedra/app/applications/${app.id}/withdraw`, {}, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })).status).toBe(200)
                if (fault) { await row(c(), `create or replace function it_block_suspend() returns trigger as $$ begin if new.status = 'suspended' and old.status <> 'suspended' then raise exception 'blocked'; end if; return new; end $$ language plpgsql`)
                  for (const t of ["foulad_tenant", "foulad_vendor"]) await row(c(), `create trigger it_block_suspend before update on ${t} for each row execute function it_block_suspend()`) }
                open()
                r1 = await first
              } finally {
                open(); spy.mockRestore()
                if (fault) for (const t of ["foulad_tenant", "foulad_vendor"]) await row(c(), `drop trigger if exists it_block_suspend on ${t}`)
              }
              out.push({ hits: await stop(), r1, app, applicant, tid })
            }
            return out
          }
          for (const kind of ["marketplace_vendor", "own_store"] as const) {
            for (const ending of ["reject", "withdraw"] as const) {
              it(`B-1: ${kind}, application ended ${ending === "reject" ? "rejected" : "withdrawn"}: the undo never leaves an ACTIVE object without a person seat (1 ms poll, 6 rounds)`, async () => {
                const res = await staleEnding(kind, ending, 6)
                for (const r of res) { expect(r.hits).toEqual([]); expect(r.r1.status).toBe(409) }
              }, 180_000)
            }
          }
          for (const kind of ["marketplace_vendor", "own_store"] as const) {
            it(`B-1: ${kind}, the SUSPENSION write fails: the object stays active AND seated (never active without a seat), the caller answers 409`, async () => {
              const [r] = await staleEnding(kind, "reject", 1, "suspend")
              expect(r.hits).toEqual([])
              expect(r.r1.status).toBe(409)
              // N-1: never silent: an audit row (ids only) and the inspection lists the active object of the rejected application.
              const audits = await row(c(), `select input_redacted from foulad_audit_log where capability = 'onboarding.ownerless_rollback_failed' and input_redacted->>'note' = 'undo_suspend_failed'`)
              expect(audits).toHaveLength(1)
              expect(JSON.stringify(audits)).not.toContain(EMAIL)
              const rep: any = await inspectAccountDeletions(c(), { graceMs: 0 })
              expect(rep.ownerless.active_with_rejected_or_withdrawn_application).toBe(1)
              expect(rep.ownerless.opaque_ids.active_rejected_or_withdrawn_ids).toEqual([audits[0].input_redacted.id])
              if (kind === "marketplace_vendor") {
                expect(await row(c(), `select 1 from foulad_vendor v where v.tenant_id = ? and v.status = 'active' and exists (select 1 from foulad_tenant_member m where m.vendor_id = v.id and m.deleted_at is null)`, [r.tid])).toHaveLength(1)
              } else {
                expect(await row(c(), `select 1 from foulad_tenant t where t.settings->>'approval_application_id' = ? and t.status = 'active' and exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)`, [r.app.id])).toHaveLength(1)
              }
            }, 120_000)
          }
          it("rollBackVendorApproval never deletes a vendor that another caller's seat points at", async () => {
            const tid = await market()
            const mk = c().resolve(MARKETPLACE_MODULE)
            const v = await mk.createVendors({ tenant_id: tid, handle: `rb${Date.now()}${++seq}`, name: "RB", commission_rate: 10, status: "suspended", metadata: { pending_owner: true } } as any)
            await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: "user_it_rb", role: "owner", vendor_id: v.id } as any)
            expect(await rollBackVendorApproval(c(), { vendorId: v.id, tenantId: tid, seatId: null, vendorCreated: true })).toBe(false)
            expect((await row(c(), `select 1 from foulad_vendor where id = ? and deleted_at is null`, [v.id]))).toHaveLength(1)
          })
          it("M-1: while the application is still PENDING because a later caller is mid-flight, the slow caller leaves its object alone: the later caller's approval ends active and usable", async () => {
            const tid = await market()
            const { applicant, app, name, decide } = await approval("marketplace_vendor", tid)
            const mkm = c().resolve(MARKETPLACE_MODULE)
            const real = mkm.updateVendors.bind(mkm)
            const mkGate = () => { let open!: () => void; let hit!: () => void; const wait = new Promise<void>((r) => { open = r }); const hitP = new Promise<void>((r) => { hit = r }); return { open, hit, wait, hitP } }
            const gates = [mkGate(), mkGate()]
            let n = 0
            const spy = jest.spyOn(mkm, "updateVendors").mockImplementation((async (...a: any[]) => { const g = gates[n++]; if (g) { g.hit(); await g.wait } return (real as any)(...a) }) as any)
            let first: Promise<any>, second: Promise<any>
            try {
              first = decide()
              await gates[0].hitP
              await backdateClaim(app.id)
              second = decide()
              await gates[1].hitP            // B stalls before its commit (the application is still pending, B's claim)
              gates[0].open()                // A resumes, activates and is refused
              const r1 = await first
              expect([r1.status, JSON.stringify(r1.data).includes("application_changed")]).toEqual([409, true])
              expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("pending")
              expect((await vendorsOf(tid, name)).map((v: any) => v.status)).not.toEqual(["suspended"])
              gates[1].open()
              expect((await second).status).toBe(200)
            } finally { gates.forEach((g) => g.open()); spy.mockRestore() }
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("approved")
            expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["active"])
            expect((await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and tenant_id = ? and vendor_id is not null and deleted_at is null`, [applicant.id, tid])).length).toBeGreaterThanOrEqual(1)
          })
          it("M-2: the inspection lists suspended pending-owner businesses and vendors that STILL hold a person seat (opaque ids), and an undo whose seat removal fails leaves exactly that", async () => {
            const tid = await market()
            const mk = c().resolve(MARKETPLACE_MODULE)
            const v = await mk.createVendors({ tenant_id: tid, handle: `seated${Date.now()}${++seq}`, name: "Seated", commission_rate: 10, status: "suspended", metadata: { pending_owner: true } } as any)
            await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: "user_it_seated", role: "owner", vendor_id: v.id } as any)
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.opaque_ids.seated_pending_ids).toEqual([v.id])
            expect(r.ownerless.suspended_pending_owner_with_seat).toBe(1)
            // An own-store undo whose seat removal fails (the business is still suspended, and now listed).
            const { app, decide } = await approval("own_store")
            const real = tenants().createTenantMembers.bind(tenants())
            let open!: () => void
            const gate = new Promise<void>((r2) => { open = r2 })
            let hit!: () => void
            const hitP = new Promise<void>((r2) => { hit = r2 })
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            const del = jest.spyOn(tenants(), "deleteTenantMembers").mockRejectedValue(new Error("cannot delete"))
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              await backdateClaim(app.id)
              expect((await decide({ decision: "reject" })).status).toBe(200)
              open()
              await first
            } finally { open(); spy.mockRestore(); del.mockRestore() }
            const [t] = await row(c(), `select id, status from foulad_tenant where deleted_at is null and settings->>'approval_application_id' = ?`, [app.id])
            expect(t.status).toBe("suspended")
            const r2: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r2.ownerless.opaque_ids.seated_pending_ids).toEqual(expect.arrayContaining([v.id, t.id]))
          })
          it("F-2: when the later caller APPROVED, the slow caller's vendor is left alone: one active vendor, the application approved, a seat for the applicant", async () => {
            const tid = await market()
            const { applicant, app, name, decide } = await approval("marketplace_vendor", tid)
            const mkm = c().resolve(MARKETPLACE_MODULE)
            const real = mkm.updateVendors.bind(mkm)
            let open!: () => void
            const gate = new Promise<void>((r) => { open = r })
            let hit!: () => void
            const hitP = new Promise<void>((r) => { hit = r })
            const spy = jest.spyOn(mkm, "updateVendors").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              await backdateClaim(app.id)
              expect((await decide()).status).toBe(200)
              open()
              await first
            } finally { open(); spy.mockRestore() }
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("approved")
            expect((await vendorsOf(tid, name)).map((v: any) => v.status)).toEqual(["active"])
            expect((await row(c(), `select 1 from foulad_tenant_member where actor_id = ? and tenant_id = ? and vendor_id is not null and deleted_at is null`, [applicant.id, tid])).length).toBeGreaterThanOrEqual(1)
            expect(await decisionAudits(app.id)).toHaveLength(1)
          })
          it("F-4: the claim id is part of the fence: a caller whose claim was replaced by another still-pending takeover decides nothing", async () => {
            const tid = await market()
            const { app, decide } = await approval("marketplace_vendor", tid)
            const real = tenants().createTenantMembers.bind(tenants())
            let open!: () => void
            const gate = new Promise<void>((r) => { open = r })
            let hit!: () => void
            const hitP = new Promise<void>((r) => { hit = r })
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              // Another caller took the application over (its claim replaced ours) and has not decided yet: the application is still pending.
              await row(c(), `update foulad_vendor_application set result = jsonb_build_object('approval_claim', jsonb_build_object('id', 'claim_other', 'at', now()::text)) where id = ?`, [app.id])
              open()
              const r1 = await first
              expect([r1.status, JSON.stringify(r1.data).includes("application_changed")]).toEqual([409, true])
            } finally { open(); spy.mockRestore() }
            const [a] = await row(c(), `select status, result from foulad_vendor_application where id = ?`, [app.id])
            expect([a.status, a.result.approval_claim.id]).toEqual(["pending", "claim_other"])
            expect(await decisionAudits(app.id)).toHaveLength(0)
          })
          it("F-4: the deletion withdraws only PENDING applications (an approved or rejected one keeps its status), and anonymises all", async () => {
            const w = await world()
            const access = c().resolve(APP_ACCESS_MODULE)
            const mk = (status: string) => access.createVendorApplications({ applicant_user_id: w.p.u, applicant_email: EMAIL, kind: "own_store", business_name: `Del ${run}${++seq}`, status })
            const [pending, approved, rejected] = [await mk("pending"), await mk("approved"), await mk("rejected")]
            expect(await outcome(callDelete(w.p.session.access))).toBe("ok")
            const st = await row(c(), `select id, status, applicant_email from foulad_vendor_application where id in (?, ?, ?)`, [pending.id, approved.id, rejected.id])
            const by = Object.fromEntries(st.map((x: any) => [x.id, x]))
            expect([by[pending.id].status, by[approved.id].status, by[rejected.id].status]).toEqual(["withdrawn", "approved", "rejected"])
            expect(st.every((x: any) => x.applicant_email === null)).toBe(true)
          })
          it("F-1: the applicant's withdraw is refused while the application is being decided, is conditional, and works once the claim is gone", async () => {
            const tid = await market()
            const { applicant, app, decide } = await approval("marketplace_vendor", tid)
            const token = ((await issueSession(c(), applicant.id, "email", "iPhone")) as any).access_token
            const withdraw = () => api.post(`/sedra/app/applications/${app.id}/withdraw`, {}, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
            const real = tenants().createTenantMembers.bind(tenants())
            let open!: () => void
            const gate = new Promise<void>((r) => { open = r })
            let hit!: () => void
            const hitP = new Promise<void>((r) => { hit = r })
            const spy = jest.spyOn(tenants(), "createTenantMembers").mockImplementationOnce((async (...a: any[]) => { hit(); await gate; return (real as any)(...a) }) as any)
            let first: Promise<any>
            try {
              first = decide()
              await hitP
              const w = await withdraw()
              expect([w.status, JSON.stringify(w.data).includes("approval_in_progress")]).toEqual([409, true])
              open()
              expect((await first).status).toBe(200)
            } finally { open(); spy.mockRestore() }
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [app.id]))[0].status).toBe("approved")
            expect((await withdraw()).status).toBe(409)   // decided: not withdrawable
            const other = await approval("marketplace_vendor", tid)
            const t2 = ((await issueSession(c(), other.applicant.id, "email", "iPhone")) as any).access_token
            const ok = await api.post(`/sedra/app/applications/${other.app.id}/withdraw`, {}, { headers: { authorization: `Bearer ${t2}` }, validateStatus: () => true })
            expect(ok.status).toBe(200)
            expect((await row(c(), `select status from foulad_vendor_application where id = ?`, [other.app.id]))[0].status).toBe("withdrawn")
          })
          it("F-2: a double fault (the audit fails AND the marker update fails) still leaves the full marker; the inspection counts it and a repeated approve completes it once", async () => {
            const tid = await market()
            const { app, decide } = await approval("marketplace_vendor", tid)
            const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
            const real = gov.createAuditLogs.bind(gov)
            const spy = jest.spyOn(gov, "createAuditLogs").mockImplementation(((...a: any[]) => ((a[0] as any)?.capability === "platform.applications.decide" ? Promise.reject(new Error("boom")) : (real as any)(...a))) as any)
            await row(c(), `create or replace function it_block_post() returns trigger as $$ begin if old.status <> 'pending' then raise exception 'blocked'; end if; return new; end $$ language plpgsql`)
            await row(c(), `create trigger it_block_post before update on foulad_vendor_application for each row execute function it_block_post()`)
            try { expect((await decide()).status).toBe(200) } finally { spy.mockRestore(); await row(c(), `drop trigger if exists it_block_post on foulad_vendor_application`) }
            expect((await row(c(), `select result->'notices_pending' as p from foulad_vendor_application where id = ?`, [app.id]))[0].p).toEqual(["audit", "notify"])
            expect((await inspectAccountDeletions(c(), { graceMs: 0 }) as any).ownerless.opaque_ids.application_notices_pending).toEqual([app.id])
            expect(await decisionAudits(app.id)).toHaveLength(0)
            // The marker was "taken" by the first caller: a repeated approve inside 5 minutes does not run the steps a second time...
            expect((await decide()).data.notices_pending).toBeUndefined()
            expect(await decisionAudits(app.id)).toHaveLength(0)
            // ...and once the taken marker expired it completes them, exactly once.
            await row(c(), `update foulad_vendor_application set result = jsonb_set(result, '{notices_taken_at}', to_jsonb((now() - interval '10 minutes')::text)) where id = ?`, [app.id])
            expect((await decide()).status).toBe(200)
            expect(await decisionAudits(app.id)).toHaveLength(1)
            expect((await row(c(), `select 1 from foulad_vendor_application where id = ? and jsonb_exists(result, 'notices_pending')`, [app.id]))).toHaveLength(0)
          })
          it("F-3: a REJECTED application's failed audit leaves a marker that the inspection counts and a repeated reject completes", async () => {
            const tid = await market()
            const { app, decide } = await approval("marketplace_vendor", tid)
            const gov = c().resolve(AGENT_GOVERNANCE_MODULE)
            const real = gov.createAuditLogs.bind(gov)
            const spy = jest.spyOn(gov, "createAuditLogs").mockImplementation(((...a: any[]) => ((a[0] as any)?.capability === "platform.applications.decide" ? Promise.reject(new Error("boom")) : (real as any)(...a))) as any)
            let r: any
            try { r = await decide({ decision: "reject" }) } finally { spy.mockRestore() }
            expect([r.status, r.data.notices_pending]).toEqual([200, true])
            expect((await inspectAccountDeletions(c(), { graceMs: 0 }) as any).ownerless.opaque_ids.application_notices_pending).toEqual([app.id])
            const again = await decide({ decision: "reject" })
            expect(again.status).toBe(200)
            expect(await decisionAudits(app.id)).toHaveLength(1)
            expect((await inspectAccountDeletions(c(), { graceMs: 0 }) as any).ownerless.applications_notices_pending).toBe(0)
          })
          it("F-4: the applicant's own application list never shows the claim or the notice markers", async () => {
            const tid = await market()
            const { applicant, app } = await approval("marketplace_vendor", tid)
            await row(c(), `update foulad_vendor_application set result = '{"kind":"marketplace_vendor","approval_claim":{"id":"claim_x","at":"2026-01-01"},"notices_pending":["audit"],"notices_taken_at":"2026-01-01"}'::jsonb where id = ?`, [app.id])
            const token = ((await issueSession(c(), applicant.id, "email", "iPhone")) as any).access_token
            const r = await api.get(`/sedra/app/applications`, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
            expect(r.status).toBe(200)
            const mine = r.data.applications.find((x: any) => x.id === app.id)
            expect(mine.result).toEqual({ kind: "marketplace_vendor" })
            expect(JSON.stringify(r.data)).not.toContain("claim_x")
          })

          // The class, code and reason that reach logs, diagnostics and 409 bodies come from code, never from request input: hostile values in every
          // user-controlled field, combined with injected server faults whose messages carry the same values.
          it("HOSTILE input: no request-controlled value reaches the class, code, reason, frames, 409 bodies, stored errors or logs of approval, withdraw, provisioning, deletion and the application list", async () => {
            const TOKENS = ["leak.person", "97317000000", "hostile-note-xyz", "hostile-idem-abc", "Error.97317000000", "Error/97317000000"]
            const lines: string[] = []
            const grab = (...a: any[]) => { lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")) }
            const logger = c().resolve("logger")
            const spies = [jest.spyOn(console, "error").mockImplementation(grab as any), jest.spyOn(console, "warn").mockImplementation(grab as any), jest.spyOn(console, "log").mockImplementation(grab as any),
              jest.spyOn(logger, "error").mockImplementation(grab as any), jest.spyOn(logger, "warn").mockImplementation(grab as any), jest.spyOn(logger, "info").mockImplementation(grab as any)]
            const bodies: string[] = []
            const hostileMsg = `boom ${EMAIL} +97317000000 Error/97317000000\nat x (/w/src/y.ts:1:2)`
            try {
              // 1. approval with hostile body, header and name, and a database fault whose message carries the values
              const own = await approval("own_store", undefined, `Shop ${EMAIL} +97317000000 Error.97317000000`)
              await row(c(), `create or replace function it_block_decision() returns trigger as $$ begin if new.status = 'approved' then raise exception 'boom leak.person@racemail.io +97317000000'; end if; return new; end $$ language plpgsql`)
              await row(c(), `create trigger it_block_decision before update on foulad_vendor_application for each row execute function it_block_decision()`)
              let r1: any
              try { r1 = await own.decide({ note: "hostile-note-xyz\nError/97317000000", handle: "error-97317000000", test_business: true }, { "x-request-id": "Error.97317000000" }) } finally { await row(c(), `drop trigger if exists it_block_decision on foulad_vendor_application`) }
              expect(r1.status).toBe(409)
              expect(JSON.stringify(r1.data)).toContain("approval_failed")
              bodies.push(JSON.stringify(r1.data))
              // 2. hostile application ids (path parameters) on decide and withdraw
              for (const bad of ["Error.97317000000", "hostile-note-xyz", "leak.person@racemail.io"]) {
                const d = await api.post(`/sedra/app/admin/applications/${encodeURIComponent(bad)}/decide`, { decision: "reject" }, { headers: { authorization: `Bearer ${own.token}` }, validateStatus: () => true })
                const w = await api.post(`/sedra/app/applications/${encodeURIComponent(bad)}/withdraw`, {}, { headers: { authorization: `Bearer ${own.token}` }, validateStatus: () => true })
                expect([d.status, w.status].every((x) => x >= 400 && x < 500)).toBe(true)
                bodies.push(JSON.stringify(d.data), JSON.stringify(w.data))
              }
              // 3. provisioning with a hostile name and Idempotency-Key and a fault whose message carries the values
              const actor = await person()
              const upd = jest.spyOn(tenants(), "updateTenants").mockRejectedValueOnce(new Error(hostileMsg))
              let perr: any
              try { perr = await register(actor, `Shop ${EMAIL} +97317000000`, "hostile-idem-abc").catch((e: any) => e) } finally { upd.mockRestore() }
              expect(perr?.details?.reason).toBeTruthy()
              bodies.push(JSON.stringify({ d: perr?.details, m: perr?.message }))
              bodies.push(JSON.stringify(await row(c(), `select error from foulad_onboarding_application where user_id = ?`, [actor.id])))
              // 4. the person's deletion with a fault whose message carries the values
              const w = await world()
              const um = jest.spyOn(c().resolve(Modules.USER), "updateUsers").mockRejectedValue(Object.assign(new Error(hostileMsg), { code: "XX001" }))
              try { const e: any = await callDelete(w.p.session.access).catch((x: any) => x); bodies.push(JSON.stringify({ d: e?.details, m: e?.message })) } finally { um.mockRestore() }
              // 5. an UNEXPECTED server error on the applicant's list with hostile query, header and the fault message
              const la = jest.spyOn(c().resolve(APP_ACCESS_MODULE), "listVendorApplications").mockRejectedValue(new Error(hostileMsg))
              let r5: any
              try { r5 = await api.get(`/sedra/app/applications?email=${encodeURIComponent(EMAIL)}&include_test=Error/97317000000`, { headers: { authorization: `Bearer ${own.token}`, "x-request-id": "Error.97317000000" }, validateStatus: () => true }) } finally { la.mockRestore() }
              expect(r5.status).toBe(500)
              bodies.push(JSON.stringify(r5.data))
            } finally { spies.forEach((x) => x.mockRestore()) }
            // The request id is the one field that may echo a (sanitized) header; every OTHER part of every log line is checked.
            const logs = lines.join("\n").replace(/request_id=\S*/g, "request_id=*")
            for (const t of TOKENS) {
              expect(bodies.join("\n")).not.toContain(t)
              expect(logs).not.toContain(t)
            }
            const diag = lines.filter((l) => l.includes("[foulad] unexpected error"))
            expect(diag.length).toBeGreaterThan(0)
            for (const l of diag) expect(l).toMatch(/^\[foulad\] unexpected error: [A-Za-z0-9_.:-]+(\/[A-Za-z0-9_.:-]+)* route=\S* request_id=\S+ frames=.*$/)
          }, 120_000)

          it("N5: the inspection lists a seat whose vendor no longer exists (opaque seat id)", async () => {
            const tid = await market()
            const u = await mkUser(c(), `dang-${run}-${++seq}@racemail.io`)
            await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: u, role: "owner", vendor_id: "ven_gone" })
            const ins: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(ins.ownerless.dangling_vendor_seats).toBe(1)
            expect(ins.ownerless.opaque_ids.dangling_vendor_seat_ids).toHaveLength(1)
          })
          it("vendor: an applicant who already has a seat is refused BEFORE any vendor is created", async () => {
            const tid = await market()
            const { applicant, name, decide } = await approval("marketplace_vendor", tid)
            await tenants().createTenantMembers({ tenant_id: tid, actor_type: "user", actor_id: applicant.id, role: "manager" })
            const r = await decide()
            expect(r.status).toBe(409)
            expect(JSON.stringify(r.data)).toContain("already has access")
            expect(await vendorsOf(tid, name)).toHaveLength(0)
          })
        })

        describe("F1: the inspection counts active businesses and vendors without a live owner", () => {
          it("opaque ids and counts only", async () => {
            const own = await provisionTenant(c(), { handle: `f1ins${Date.now()}${++seq}`, name: "F1 Inspect" } as any)
            const mk = c().resolve(MARKETPLACE_MODULE)
            const v = await mk.createVendors({ tenant_id: own.tenant.id, handle: `f1v${seq}`, name: "F1 Orphan Vendor", commission_rate: 10 })
            const r: any = await inspectAccountDeletions(c(), { graceMs: 0 })
            expect(r.ownerless.active_tenants).toBeGreaterThanOrEqual(1)
            expect(r.ownerless.opaque_ids.tenants).toContain(own.tenant.id)
            expect(r.ownerless.opaque_ids.vendors).toContain(v.id)
            expect(JSON.stringify(r)).not.toMatch(/F1 Inspect|F1 Orphan|@/)
          })
        })

        describe("F2: personal data in errors of these flows", () => {
          it("the person's deletion BEFORE the marker answers a stable retryable error and logs no message text", async () => {
            const w = await world()
            const { actor, sessionId } = await appActor(c(), `Bearer ${w.p.session.access}`, { allowDeleted: true })
            const spy = jest.spyOn(c().resolve(APP_ACCESS_MODULE), "listAppSessions").mockRejectedValue(new Error(`boom ${EMAIL}`))
            const errs = jest.spyOn(console, "error").mockImplementation(() => undefined)
            let o = ""
            try { o = await outcome(deleteMyAccount(c(), actor as any, sessionId, "DELETE")) } finally { spy.mockRestore(); errs.mockRestore() }
            expect(o).toBe("409:account_deletion_interrupted")
            expect(JSON.stringify(errs.mock.calls)).not.toContain(EMAIL)
          })
          it("a failed notification inbox write logs the error class only", async () => {
            const w = await world()
            const spy = jest.spyOn(c().resolve(APP_ACCESS_MODULE), "createAppNotifications").mockRejectedValue(Object.assign(new Error(`inbox ${EMAIL}`), { code: "XX001" }))
            const logger = c().resolve("logger")
            const lines: string[] = []
            const le = jest.spyOn(logger, "error").mockImplementation((...a: any[]) => { lines.push(a.join(" ")) })
            try { await require("../../src/lib/foulad/push").notifyUsers(c(), [w.co], { title: "t", body: "b", data: {} }) } finally { spy.mockRestore(); le.mockRestore() }
            expect(lines.join("\n")).toMatch(/notification inbox write failed/)
            expect(lines.join("\n")).not.toContain(EMAIL)
          })
        })

        describe("F3: the audit row of the deletion is not suppressed by an earlier row for the same person and business", () => {
          it("a pre-existing member_removed row does not stop the account_deleted row", async () => {
            const w = await world()
            await row(c(), `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at)
              values ('aud_f3_${run}${seq}', 'system', 'sedra', ?, 'ai.connections.revoke_on_access_change', 'sensitive', 'success', 'system', ?::jsonb, '{}'::jsonb, 0, now(), now())`, [w.tid, JSON.stringify({ user_id: w.p.u, reason: "member_removed" })])
            const ai = await mkAi(w.tid, w.p.u)
            await marker0(w.p.u)
            await completeAccountDeletions(c(), run0)
            expect(await status(ai)).toBe("revoked")
            const reasons = (await row(c(), `select input_redacted->>'reason' as r from foulad_audit_log where capability = 'ai.connections.revoke_on_access_change' and tenant_id = ?`, [w.tid])).map((x: any) => x.r).sort()
            expect(reasons).toEqual(["account_deleted", "member_removed"])
          })
        })

        describe("F4: accounts that never failed go first", () => {
          it("600 due failing accounts with lower ids do not delay a healthy one (limit 1)", async () => {
            await row(c(), `insert into "user" (id, email, metadata, created_at, updated_at)
              select 'user_00fail' || lpad(g::text, 4, '0'), 'fail' || g || '@racemail.io',
                jsonb_build_object('sedra_deleted_at', ?::text, 'sedra_deletion_job', jsonb_build_object('attempts', 2, 'next_at', ?::text)), now(), now() from generate_series(1, 600) g`,
              [new Date(Date.now() - 86400_000).toISOString(), new Date(Date.now() - 3600_000).toISOString()])
            const w = await world()
            await marker0(w.p.u)
            const out: any = await completeAccountDeletions(c(), { ...run0, limit: 1 })
            expect(out.completed).toBe(1)
            expect((await row(c(), `select email from "user" where id = ?`, [w.p.u]))[0].email).toMatch(/@users\.sedra\.invalid$/)
          })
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
