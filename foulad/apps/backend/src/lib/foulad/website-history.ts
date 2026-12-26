import crypto from "crypto"

/**
 * Draft edit history (undo and redo), stored per draft inside the existing draft_changed_by column (no new table):
 * a bounded stack of reversible changes, each bound to the draft revision it came from and led to. It never touches
 * the published website or the version history. Every write goes through updateDraft (the single write path), which
 * records here; an edit made through any path that does not record simply breaks the chain, and undo then refuses
 * (history_stale) instead of guessing.
 */
export const HISTORY_KEY = "edit_history"
export const HISTORY_MAX_ENTRIES = 20
export const HISTORY_MAX_BYTES = 400_000
export const ACCEPTED_MAX = 500
/** The top-level website keys a draft change can touch (and so an entry can restore). */
export const DRAFT_KEYS = ["branding", "announcement", "seo", "contact", "social", "navigation", "footer", "catalog", "home", "pages"] as const

export type HistoryEntry = {
  id: string; at: string; op: string; label: string
  rev_before: string; rev_after: string
  before: Record<string, unknown>; after: Record<string, unknown>
  keys: string[]; theme_changed?: boolean
  by?: { type?: string; id?: string; channel?: string | null }
}
export type History = { v: 1; cursor: number; entries: HistoryEntry[]; accepted: Record<string, string> }

export const emptyHistory = (): History => ({ v: 1, cursor: 0, entries: [], accepted: {} })
export const hashOf = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex").slice(0, 16)

export function readHistory(changedBy: any): History {
  const h = changedBy?.[HISTORY_KEY]
  if (!h || h.v !== 1 || !Array.isArray(h.entries) || typeof h.cursor !== "number") return emptyHistory()
  return { v: 1, cursor: Math.max(0, Math.min(h.cursor, h.entries.length)), entries: h.entries, accepted: h.accepted && typeof h.accepted === "object" ? h.accepted : {} }
}

/** draft_changed_by as clients see it: the history stack stays server-side. */
export function publicChangedBy(changedBy: any) {
  if (!changedBy || typeof changedBy !== "object") return changedBy ?? null
  const { [HISTORY_KEY]: _h, ...rest } = changedBy
  return Object.keys(rest).length ? rest : null
}

/** The top-level keys whose values differ, as { before, after } partial documents (absent keys are null). */
export function diffKeys(prev: any, next: any) {
  const before: Record<string, unknown> = {}, after: Record<string, unknown> = {}
  for (const k of DRAFT_KEYS) {
    if (JSON.stringify(prev?.[k] ?? null) === JSON.stringify(next?.[k] ?? null)) continue
    before[k] = prev?.[k] ?? null
    after[k] = next?.[k] ?? null
  }
  return { before, after, keys: Object.keys(before) }
}

/** An absent optional key is restored as its neutral value (catalog: {} means "show", the earlier behaviour). */
export const restorable = (key: string, v: unknown) => (v === null && key === "catalog" ? {} : v)

/** The history after a normal edit: redo entries are dropped, a broken chain starts over, the stack is bounded. */
export function recordEdit(h: History, e: Omit<HistoryEntry, "id" | "at">): History {
  const base = h.cursor > 0 && h.entries[h.cursor - 1]?.rev_after !== e.rev_before ? emptyHistory() : h
  const entries = [...base.entries.slice(0, base.cursor), { ...e, id: `h_${crypto.randomBytes(5).toString("hex")}`, at: new Date().toISOString() }]
  while (entries.length > HISTORY_MAX_ENTRIES) entries.shift()
  while (entries.length > 1 && JSON.stringify(entries).length > HISTORY_MAX_BYTES) entries.shift()
  if (JSON.stringify(entries).length > HISTORY_MAX_BYTES) return { ...emptyHistory(), accepted: base.accepted }
  return { v: 1, cursor: entries.length, entries, accepted: base.accepted }
}

export const historyView = (h: History) => ({
  can_undo: h.cursor > 0, can_redo: h.cursor < h.entries.length, limit: HISTORY_MAX_ENTRIES,
  entries: h.entries.map((e, i) => ({ id: e.id, at: e.at, op: e.op, label: e.label, keys: e.keys, theme_changed: !!e.theme_changed, by: e.by ?? null, applied: i < h.cursor })),
})
