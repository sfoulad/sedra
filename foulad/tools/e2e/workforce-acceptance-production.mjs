#!/usr/bin/env node
/**
 * Living Workforce acceptance on a permanent QA business (default qa-shop): PERSISTED lifecycle evidence for the five
 * wave-1 monitors, through the public app API (/sedra/app/invoke) as a QA person. Never run against a real business.
 *
 * For each skill: enable -> dry run (dry_run: true, changes nothing) -> persisted execution (trigger manual) -> second
 * execution (exactly-once: nothing re-alerted; escalations where deadlines passed) -> run history with audit ids ->
 * specialist status. Then resolution: one overdue order is moved to ready and one out-of-stock item is restocked on the
 * QA business, and the resolving runs (event or schedule) are awaited. Evidence is written to REPORT (JSON): run ids,
 * episode ids, audit ids, notification ids. Prints summaries only, never tokens or customer data.
 *
 * Env: BASE_URL (or BASE; default https://api.sedra.one; ALLOW_DEMO_MUTATIONS=1 is required for any non-local host), QA_AUTH_SECRET_FILE (the QA secret; DEV_AUTH_SECRET locally),
 *      QA_EMAIL (a reserved QA identity with manager or owner role on the business), TENANT (default qa-shop),
 *      REPORT (default ./workforce-acceptance-report.json), RESOLVE=0 to skip the two resolution writes,
 *      KEEP_ENABLED=0 to switch the skills off again at the end (default: leave them on, so the schedule keeps running).
 * Requires the Living Workforce to be on (the default; SEDRA_DISABLE_LIVING_WORKFORCE must not be set on the server).
 */
import fs from "fs"

const BASE = (process.env.BASE_URL || process.env.BASE || "https://api.sedra.one").replace(/\/$/, "")
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error("Set ALLOW_DEMO_MUTATIONS=1 (permanent QA businesses only)."); process.exit(2) }
const TENANT = process.env.TENANT || "qa-shop"
const PERMANENT_QA = ["qa-shop", "qa-market", "qa-sedra-app-1"]
if (!PERMANENT_QA.includes(TENANT)) { console.error(`Refusing: ${TENANT} is not a permanent QA business`); process.exit(2) }
const SECRET = process.env.QA_AUTH_SECRET_FILE ? fs.readFileSync(process.env.QA_AUTH_SECRET_FILE, "utf8").trim() : process.env.DEV_AUTH_SECRET
const EMAIL = process.env.QA_EMAIL
if (!SECRET || !EMAIL) { console.error("Set QA_AUTH_SECRET_FILE (or DEV_AUTH_SECRET) and QA_EMAIL"); process.exit(2) }
const REPORT = process.env.REPORT || "./workforce-acceptance-report.json"
const SKILLS = ["inventory.stock_watch", "sales.preparation_watch", "finance.unpaid_followup", "manager.approvals_watch", "manager.daily_briefing"]
const rid = () => Math.random().toString(36).slice(2, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function http(method, path, { token, body } = {}) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, json: await r.json().catch(() => ({})) }
}
const evidence = { base: BASE, tenant: TENANT, started_at: new Date().toISOString(), skills: {}, checks: [] }
let failed = 0
const check = (name, ok, detail = null) => { evidence.checks.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`); if (!ok) failed++ }

const s = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: EMAIL, device_name: "workforce-acceptance" } })
if (!s.json.access_token) { console.error(`QA sign-in failed (${s.status})`); process.exit(1) }
const token = s.json.access_token
const invoke = async (capability, input = {}, write = false) => (await http("POST", `/sedra/app/invoke/${capability}`, { token, body: { tenant: TENANT, input, ...(write ? { idempotency_key: `wf-acc-${capability}-${rid()}` } : {}) } })).json
const ok = (r) => r && r.ok === true

const list = await invoke("workforce.skills.list")
check("workforce.skills.list answers (flag on)", ok(list), ok(list) ? null : list.error)
if (!ok(list)) { fs.writeFileSync(REPORT, JSON.stringify(evidence, null, 1)); process.exit(1) }
check("the five wave-1 skills are offered", SKILLS.every((k) => list.data.skills.some((x) => x.skill_key === k)))

for (const key of SKILLS) {
  const e = (evidence.skills[key] = {})
  const params = key === "manager.daily_briefing" ? { time_of_day: "08:00", ai_assist: false } : {}
  const cfg = await invoke("workforce.skills.configure", { skill_key: key, enabled: true, params }, true)
  check(`${key}: enabled by a person (audited)`, ok(cfg) && !!cfg.meta?.audit_id, ok(cfg) ? { audit_id: cfg.meta.audit_id } : cfg.error)
  e.configure_audit_id = cfg.meta?.audit_id ?? null
  const dry = await invoke("workforce.skills.run", { skill_key: key, mode: "dry_run" }, true)
  check(`${key}: dry run recorded as dry_run and changes nothing`, ok(dry) && dry.data.run.dry_run === true && dry.data.run.status === "succeeded" && (dry.data.run.outcome?.notifications ?? 0) === 0, ok(dry) ? { run_id: dry.data.run.id, decision: dry.data.run.decision } : dry.error)
  e.dry_run = ok(dry) ? { run_id: dry.data.run.id, decision: dry.data.run.decision } : null
  const r1 = await invoke("workforce.skills.run", { skill_key: key, mode: "execute" }, true)
  const run1 = r1.data?.run
  check(`${key}: persisted execution succeeded`, ok(r1) && run1.dry_run === false && run1.status === "succeeded", ok(r1) ? { run_id: run1.id, outcome: run1.outcome } : r1.error)
  e.execution_1 = run1 ? { run_id: run1.id, trigger: run1.trigger, outcome: run1.outcome, usage: run1.usage, audit_ids: (run1.actions ?? []).filter((a) => a.audit_id).map((a) => ({ capability: a.capability, audit_id: a.audit_id, status: a.status })), notifications: (run1.actions ?? []).filter((a) => a.type === "notification") } : null
  check(`${key}: every capability call carries an audit id`, !!run1 && (run1.actions ?? []).filter((a) => a.capability).every((a) => a.audit_id))
  check(`${key}: deterministic (no AI tokens)`, run1?.usage?.mode === "deterministic" && run1?.usage?.input_tokens === 0)
  if (key !== "manager.daily_briefing") {
    const r2 = await invoke("workforce.skills.run", { skill_key: key, mode: "execute" }, true)
    const run2 = r2.data?.run
    check(`${key}: second execution re-alerts nothing already open (exactly once per episode)`, ok(r2) && (run2.outcome?.opened ?? 0) === 0, ok(r2) ? { run_id: run2.id, outcome: run2.outcome } : r2.error)
    e.execution_2 = run2 ? { run_id: run2.id, outcome: run2.outcome } : null
  }
}

const status = await invoke("workforce.specialists.status", { period_days: 1 })
check("workforce.specialists.status answers with real engine state", ok(status), ok(status) ? null : status.error)
evidence.specialists = (status.data?.specialists ?? []).map((x) => ({ key: x.key, state: x.activity.state, last_finished: x.activity.last_finished, open_alerts: x.needs_attention.open_alerts_count, open_tasks: x.needs_attention.open_tasks, pending_approvals: x.needs_attention.pending_approvals, outcomes: x.outcomes, sample_alerts: x.needs_attention.open_alerts.slice(0, 3).map((a) => ({ episode_id: a.episode_id, skill_key: a.skill_key, subject: a.subject.type, escalation_level: a.escalation_level, task_id: a.task_id })) }))

const notes = await http("GET", `/sedra/app/notifications?limit=100`, { token })
const items = (notes.json.notifications ?? []).filter((n) => n.data?.type === "workforce")
check("workforce notifications in the inbox identify the specialist by role key, in both languages", items.length > 0 && items.every((n) => n.data?.sender_role && n.data?.i18n?.title?.ar), { count: items.length })
evidence.notifications = items.slice(0, 20).map((n) => ({ id: n.id, specialist: n.data?.specialist, skill_key: n.data?.skill_key, kind: n.data?.kind, run_id: n.data?.run_id, title_en: n.data?.i18n?.title?.en, title_ar: n.data?.i18n?.title?.ar }))

if (process.env.RESOLVE !== "0") {
  // Resolution on QA data: one overdue order made ready, one out-of-stock variant restocked; the event (or the next
  // scheduled run) resolves its episode and closes the specialist's task.
  const runsOf = async (k) => (await invoke("workforce.runs.list", { skill_key: k, include_dry_runs: false, limit: 50 })).data?.runs ?? []
  const prepAlert = (status.data?.specialists ?? []).find((x) => x.key === "sales")?.needs_attention.open_alerts.find((a) => a.skill_key === "sales.preparation_watch")
  const stockAlert = (status.data?.specialists ?? []).find((x) => x.key === "inventory")?.needs_attention.open_alerts.find((a) => a.skill_key === "inventory.stock_watch")
  const resolved = {}
  if (prepAlert) {
    for (const [cap, input] of [["orders.accept", {}], ["orders.prepare", {}], ["orders.ready", { ready_for: "pickup" }]]) await invoke(cap, { order_id: prepAlert.subject.id, ...input }, true)
    resolved.preparation = prepAlert.episode_id
  }
  if (stockAlert) {
    const levels = await invoke("inventory.levels.list", {})
    const rows = Array.isArray(levels.data) ? levels.data : []
    const alerts = (status.data?.specialists ?? []).find((x) => x.key === "inventory")?.needs_attention.open_alerts.filter((a) => a.skill_key === "inventory.stock_watch") ?? []
    for (const a of alerts) {
      const lvl = rows.find((l) => a.subject_key === `stock_out:${l.variant_id}:${l.location_id}` && l.available_quantity <= 0)
      if (!lvl) continue
      await invoke("inventory.levels.set", { variant_id: lvl.variant_id, location_id: lvl.location_id, adjust_by: 10 - lvl.available_quantity + 10, note: "Workforce acceptance: restock to verify resolution" }, true)
      resolved.stock = a.episode_id
      break
    }
  }
  for (let i = 0; i < 24 && Object.keys(resolved).length; i++) {
    await sleep(5000)
    const st = await invoke("workforce.specialists.status", { period_days: 1 })
    const stillOpen = (id) => (st.data?.specialists ?? []).some((x) => x.needs_attention.open_alerts.some((a) => a.episode_id === id))
    if (Object.values(resolved).every((id) => !stillOpen(id))) break
  }
  const st2 = await invoke("workforce.specialists.status", { period_days: 1 })
  for (const [k, id] of Object.entries(resolved)) {
    const open = (st2.data?.specialists ?? []).some((x) => x.needs_attention.open_alerts.some((a) => a.episode_id === id))
    const skill = k === "stock" ? "inventory.stock_watch" : "sales.preparation_watch"
    const by = (await runsOf(skill)).find((r) => (r.outcome?.resolved ?? 0) > 0)
    check(`${skill}: alert resolved after the change (event or next scheduled run)`, !open && !!by, { episode_id: id, resolving_run: by ? { id: by.id, trigger: by.trigger, outcome: by.outcome } : null })
  }
}

if (process.env.KEEP_ENABLED === "0") for (const key of SKILLS) await invoke("workforce.skills.configure", { skill_key: key, enabled: false }, true)
evidence.finished_at = new Date().toISOString()
evidence.failed = failed
fs.writeFileSync(REPORT, JSON.stringify(evidence, null, 1))
console.log(`${failed ? "FAILED" : "PASSED"}: ${evidence.checks.length - failed}/${evidence.checks.length} checks. Evidence: ${REPORT}`)
process.exit(failed ? 1 : 0)
