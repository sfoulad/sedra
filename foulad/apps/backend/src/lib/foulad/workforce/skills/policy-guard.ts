import { defineSkill } from "../engine"
import { AGENT_GOVERNANCE_MODULE } from "../../../../modules/agent-governance"
import { approvalPresentation } from "../../approval-kinds"
import { adviceNotice, type Advice, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): manager.policy_guard. Checks each pending approval that changes prices, promotions, the catalogue,
 * campaigns or the website against the business's active policies (memory.policies.check, the same check assistants use
 * before proposing) and tells the owners once when a request would break a policy, with the policy named. Advisory: it
 * never approves, rejects or changes anything. A request the policy check cannot evaluate (no policy adapter for it, or
 * an input it cannot read) is skipped and counted, never guessed. Reads the business's own pending approvals only.
 */
const IN_SCOPE = /^promotions\.|^catalog\.|price|^website\.publish|^campaigns\./

export default defineSkill({
  key: "manager.policy_guard",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Policy check on requests", ar: "مطابقة الطلبات مع السياسات" },
  description: {
    en: "Tells you once when a request waiting for your approval (a discount, price change or publishing) would break one of your business policies, so you decide knowing it.",
    ar: "يبلّغك مرة واحدة عندما يخالف طلب ينتظر موافقتك (خصم أو تغيير سعر أو نشر) إحدى سياسات نشاطك، لتقرر وأنت على علم.",
  },
  triggers_text: { en: "When a request needs approval, and every 30 minutes.", ar: "عند وصول طلب يحتاج موافقة، وكل 30 دقيقة." },
  covers: ["manager.policy_guard@1"],
  params: {},
  capabilities: ["memory.policies.check"],
  events: ["foulad.approval.created"],
  schedule: { every_minutes: 30 },
  notify: "owners",
  async evaluate(ctx) {
    const gov = ctx.container.resolve(AGENT_GOVERNANCE_MODULE)
    const rows: any[] = await gov.listApprovalRequests({ tenant_id: ctx.tenant.id, status: "pending" }, { take: 50, order: { created_at: "DESC" } })
    const breaches: Breach[] = []
    let checked = 0, unevaluable = 0
    for (const a of rows) {
      if (!IN_SCOPE.test(String(a.capability)) || new Date(a.expires_at) <= ctx.now) continue
      const r: any = await ctx.tryCall("memory.policies.check", { capability: a.capability, input: a.input ?? {} })
      if (!r.ok || !r.data?.checked) { unevaluable++; continue }
      checked++
      const v: any[] = r.data.violations ?? []
      if (!v.length) continue
      const p: any = approvalPresentation({ capability: a.capability, tenant_id: ctx.tenant.id, input: a.input ?? {} })
      const blocks = v.some((x) => x.enforcement === "block")
      const advice: Advice = {
        what: fill({ en: "A request waiting for approval ({l}) goes against your policy \"{p}\".", ar: "طلب ينتظر الموافقة ({l}) يخالف سياستك \"{p}\"." }, { l: p?.summary ?? { en: a.capability, ar: a.capability }, p: String(v[0].title).slice(0, 80) }),
        why: { en: String(v[0].message).slice(0, 200), ar: "يخرج هذا الطلب عن الحدود التي وضعتها لنشاطك." },
        recommend: blocks ? { en: "Decline the request, or change the policy first if the policy is out of date.", ar: "ارفض الطلب، أو عدّل السياسة أولًا إن كانت قديمة." } : { en: "Review the request against the policy before you approve it.", ar: "راجع الطلب مقابل السياسة قبل الموافقة عليه." },
        specialist: "manager", action: { en: "Open the request in Approvals.", ar: "افتح الطلب في الموافقات." }, target: { screen: "approvals.detail", id: a.id },
      }
      advice.supporting = v.slice(0, 3).map((x: any) => fact("Policy", "السياسة", String(x.message).slice(0, 160)))
      breaches.push({ subject_key: `policy:${a.id}`, subject_type: "approval", subject_id: a.id, severity: "warning", data: { label: String(p?.summary?.en ?? a.capability).slice(0, 80), advice, policy_ids: v.map((x) => x.policy_id).slice(0, 5), capability: a.capability, enforcement: blocks ? "block" : "warn" } })
    }
    return { breaches, decision: { pending: rows.length, checked, skipped_unevaluable: unevaluable, violating: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A request goes against your policy", ar: "طلب يخالف سياستك" }, many: (n) => ({ en: `${n} requests go against your policies`, ar: `${n} طلبات تخالف سياساتك` }) }, eps)
  },
})
