/**
 * Why a specialist's activity state is "attention". The state is derived from three conditions (open alerts, approvals
 * routed to the specialist, tasks blocked on the person's decision); this returns the same conditions as stable codes with counts,
 * bilingual wording and the place to act. Null unless the state is "attention", so clients never have to invent a reason.
 */
export type AttentionReason = {
  code: "open_alerts" | "pending_approvals" | "tasks_waiting_on_you"
  count: number
  message: { en: string; ar: string }
  target: { type: "alerts" | "approvals" | "tasks" }
}

/** Ref type an executor attaches to a blocked task that waits for a decision of the person (not for another task or system). */
export const USER_DECISION_REF = "user_decision"

/** A task raises the hand only when it is blocked and waits for a person; todo, in progress and internally blocked tasks do not. */
export function isBlockedOnUser(t: { status?: string; refs?: unknown }): boolean {
  return t.status === "blocked" && Array.isArray(t.refs) && (t.refs as any[]).some((r) => r?.type === USER_DECISION_REF)
}

/**
 * The refs of a task after a report or update. The user_decision marker is kept only while the task is blocked, and is
 * added or removed by an explicit `awaitingUser` (true: the block waits for the person's decision; false: it does not).
 * When `awaitingUser` is not given, an existing marker stays only while the task remains blocked. Every other ref is kept.
 */
export function refsWithUserDecision<T extends { type?: string }>(refs: T[] | null | undefined, blocked: boolean, awaitingUser?: boolean): any[] {
  const rest = (refs ?? []).filter((r) => r?.type !== USER_DECISION_REF)
  const had = (refs ?? []).some((r) => r?.type === USER_DECISION_REF)
  const keep = blocked && (awaitingUser === undefined ? had : awaitingUser)
  return keep ? [...rest, { type: USER_DECISION_REF }] : rest
}

export function attentionReasonsOf(
  state: string,
  n: { alerts: number; approvals: number; tasks: number }
): AttentionReason[] | null {
  if (state !== "attention") return null
  const out: AttentionReason[] = []
  if (n.alerts) out.push({ code: "open_alerts", count: n.alerts, message: { en: `${n.alerts} open alert${n.alerts === 1 ? "" : "s"} need${n.alerts === 1 ? "s" : ""} a decision`, ar: `${n.alerts} تنبيه مفتوح يحتاج إلى قرار` }, target: { type: "alerts" } })
  if (n.approvals) out.push({ code: "pending_approvals", count: n.approvals, message: { en: `${n.approvals} approval${n.approvals === 1 ? "" : "s"} waiting for you`, ar: `${n.approvals} موافقة بانتظارك` }, target: { type: "approvals" } })
  if (n.tasks) out.push({ code: "tasks_waiting_on_you", count: n.tasks, message: { en: `${n.tasks} task${n.tasks === 1 ? "" : "s"} waiting for your decision`, ar: `${n.tasks} مهمة بانتظار قرارك` }, target: { type: "tasks" } })
  return out
}
