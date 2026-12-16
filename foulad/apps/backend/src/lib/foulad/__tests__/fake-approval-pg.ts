/** In-memory stand-in for the PG connection used by the approval claim: emulates the conditional update on the fake rows. */
export function fakeApprovalPg(rows: () => any[]) {
  return {
    raw: async (sql: string, args: any[] = []) => {
      if (!sql.includes("foulad_approval_request")) return { rows: [{ ms: String(Date.now()) }] }
      if (/set status = 'pending'/.test(sql)) {
        const [id, from] = args
        const r = rows().find((a) => a.id === id && a.status === from)
        if (r) Object.assign(r, { status: "pending", decided_by: null, decided_at: null })
        return { rows: [] }
      }
      const [status, by, at, id] = args
      const r = rows().find((a) => a.id === id && a.status === "pending")
      if (!r) return { rows: [] }
      Object.assign(r, { status, decided_by: by, decided_at: at })
      return { rows: [{ id }] }
    },
  }
}
