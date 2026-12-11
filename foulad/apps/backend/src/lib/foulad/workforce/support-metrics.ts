import { HOUR, median, ms, round1 } from "./support-kit"

/**
 * Service-quality figures from conversations read with support.conversations.get (history and messages). Pure and deterministic.
 * A figure that cannot be known (a very long thread whose first reply is not in the page read) is null, never zero.
 *  - first response: from the conversation's creation to the first public message of the business (a person or Maryam).
 *  - resolution: from creation to the first move to resolved or closed.
 *  - reopen: a status change from resolved or closed back to open inside the window.
 */
export type ConvFacts = { id: string; created_at: string; first_response_hours: number | null; resolution_hours: number | null; resolved_at: string | null; reopened: boolean }

export function factsOf(g: any): ConvFacts | null {
  const conv = g?.conversation
  if (!conv?.id || !conv.created_at) return null
  const created = ms(conv.created_at)
  const history: any[] = Array.isArray(g.history) ? g.history : []
  const statusMoves = history.filter((h) => h?.type === "status")
  const done = statusMoves.find((h) => (h.to === "resolved" || h.to === "closed") && ms(h.at) >= created)
  const reopen = statusMoves.some((h) => (h.from === "resolved" || h.from === "closed") && h.to === "open")
  // Messages come newest first and are complete only when there is no next page.
  const complete = !g.next_cursor
  const firstReply = (g.messages ?? [])
    .filter((m: any) => m?.sender?.party === "business" && m.visibility === "public" && m.origin !== "system" && !m.deleted)
    .map((m: any) => ms(m.created_at)).sort((a: number, b: number) => a - b)[0]
  return {
    id: conv.id, created_at: conv.created_at,
    first_response_hours: complete && Number.isFinite(firstReply) ? round1((firstReply - created) / HOUR) : null,
    resolution_hours: done ? round1((ms(done.at) - created) / HOUR) : null,
    resolved_at: done?.at ?? null,
    reopened: reopen,
  }
}

export type Quality = {
  sample: number; created: number; responded: number; median_first_response_hours: number | null; within_target_pct: number | null
  resolved: number; median_resolution_hours: number | null; reopened: number; reopen_pct: number | null
}
export function summarize(facts: ConvFacts[], since: Date, respondHours: number): Quality {
  const inWindow = (iso: string | null) => !!iso && ms(iso) >= since.getTime()
  const created = facts.filter((f) => inWindow(f.created_at))
  const responded = created.filter((f) => f.first_response_hours !== null)
  const resolved = facts.filter((f) => inWindow(f.resolved_at) && f.resolution_hours !== null)
  const base = new Set([...resolved.map((f) => f.id), ...facts.filter((f) => f.reopened).map((f) => f.id)])
  const reopened = facts.filter((f) => f.reopened)
  return {
    sample: facts.length, created: created.length, responded: responded.length,
    median_first_response_hours: median(responded.map((f) => f.first_response_hours as number)),
    within_target_pct: responded.length ? Math.round((responded.filter((f) => (f.first_response_hours as number) <= respondHours).length / responded.length) * 100) : null,
    resolved: resolved.length, median_resolution_hours: median(resolved.map((f) => f.resolution_hours as number)),
    reopened: reopened.length, reopen_pct: base.size ? Math.min(100, Math.round((reopened.length / base.size) * 100)) : null,
  }
}

/** Reads up to `max` conversations with support.conversations.get and turns them into facts. Null when the helpdesk cannot be read. */
export async function loadFacts(ctx: any, convs: any[], max = 60): Promise<ConvFacts[]> {
  const out: ConvFacts[] = []
  for (const c of convs.slice(0, max)) {
    const r: any = await ctx.tryCall("support.conversations.get", { conversation_id: c.id, messages_limit: 100 })
    if (!r?.ok) continue
    const f = factsOf(r.data)
    if (f) out.push(f)
  }
  return out
}
