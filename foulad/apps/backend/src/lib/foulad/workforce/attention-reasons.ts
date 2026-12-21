/**
 * Why a specialist's activity state is "attention". The state is derived from three conditions (open alerts, approvals
 * routed to the specialist, open tasks it assigned); this returns the same conditions as stable codes with counts,
 * bilingual wording and the place to act. Null unless the state is "attention", so clients never have to invent a reason.
 */
export type AttentionReason = {
  code: "open_alerts" | "pending_approvals" | "open_tasks"
  count: number
  message: { en: string; ar: string }
  target: { type: "alerts" | "approvals" | "tasks" }
}

export function attentionReasonsOf(
  state: string,
  n: { alerts: number; approvals: number; tasks: number }
): AttentionReason[] | null {
  if (state !== "attention") return null
  const out: AttentionReason[] = []
  if (n.alerts) out.push({ code: "open_alerts", count: n.alerts, message: { en: `${n.alerts} open alert${n.alerts === 1 ? "" : "s"} need${n.alerts === 1 ? "s" : ""} a decision`, ar: `${n.alerts} تنبيه مفتوح يحتاج إلى قرار` }, target: { type: "alerts" } })
  if (n.approvals) out.push({ code: "pending_approvals", count: n.approvals, message: { en: `${n.approvals} approval${n.approvals === 1 ? "" : "s"} waiting for you`, ar: `${n.approvals} موافقة بانتظارك` }, target: { type: "approvals" } })
  if (n.tasks) out.push({ code: "open_tasks", count: n.tasks, message: { en: `${n.tasks} open task${n.tasks === 1 ? "" : "s"} assigned by this specialist`, ar: `${n.tasks} مهمة مفتوحة من هذا المتخصص` }, target: { type: "tasks" } })
  return out
}
