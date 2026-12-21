/**
 * In-memory stand-in for the PG connection used by the approval decision SQL: emulates each conditional update
 * (claim, release, execution marker, expiry, uncertain recording) on the fake rows, with the same guards as the real SQL.
 */
export function fakeApprovalPg(rows: () => any[]) {
  const find = (id: string, pred: (r: any) => boolean = () => true) => rows().find((a) => a.id === id && pred(a))
  const started = (r: any) => !!r.result && r.result.execution !== undefined && r.result.execution !== null
  return {
    raw: async (sql: string, args: any[] = []) => {
      if (!sql.includes("foulad_approval_request")) return { rows: [{ ms: String(Date.now()) }] }
      // Release of a started execution that was refused without side effect: only the claimant, only a started, approved row.
      if (/set status = 'pending'.*result = null/.test(sql)) {
        const [id, by] = args
        const r = find(id, (a) => a.status === "approved" && a.result?.execution === "started" && a.decided_by === by)
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", decided_by: null, decided_at: null, result: null })
        return { rows: [{ id }] }
      }
      // Release to pending: only while no execution has started.
      if (/set status = 'pending'/.test(sql)) {
        const [id, from] = args
        const r = find(id, (a) => a.status === from && !started(a))
        if (r) Object.assign(r, { status: "pending", decided_by: null, decided_at: null })
        return { rows: [] }
      }
      // Execution marker: only for the claimant, and only while nothing is recorded yet.
      if (/set result = \?::jsonb, updated_at = now\(\) where id = \? and status = 'approved'/.test(sql)) {
        const [json, id, by] = args
        const r = find(id, (a) => a.status === "approved" && a.decided_by === by && (a.result === null || a.result === undefined))
        if (!r) return { rows: [] }
        r.result = JSON.parse(json)
        return { rows: [{ id }] }
      }
      // Expiry of one request: only while still pending.
      if (/set status = 'expired'/.test(sql)) {
        const [id] = args
        const r = find(id, (a) => a.status === "pending")
        if (!r) return { rows: [] }
        r.status = "expired"
        return { rows: [{ id }] }
      }
      // Recording a started execution as failed + uncertain (sweep and the failure path): only a started, approved row.
      if (/set status = 'failed'/.test(sql)) {
        const [json, id] = args
        const r = find(id, (a) => a.status === "approved" && a.result?.execution === "started")
        if (!r) return { rows: [], rowCount: 0 }
        r.status = "failed"
        r.result = { ...JSON.parse(json), started_at: r.result.started_at ?? null }
        return { rows: [{ id }], rowCount: 1 }
      }
      // Claim: pending, not expired.
      const [status, by, at, id] = args
      const r = find(id, (a) => a.status === "pending" && (!a.expires_at || new Date(a.expires_at).getTime() > Date.now()))
      if (!r) return { rows: [] }
      Object.assign(r, { status, decided_by: by, decided_at: at })
      return { rows: [{ id }] }
    },
  }
}
