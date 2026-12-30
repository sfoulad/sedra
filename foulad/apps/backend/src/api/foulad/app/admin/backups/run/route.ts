import { appRoute } from "../../../_route"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { backupConfigured, runBackup } from "../../../../../../lib/foulad/backup"
import { withHeartbeat } from "../../../../../../lib/foulad/jobs"
import { AGENT_GOVERNANCE_MODULE } from "../../../../../../modules/agent-governance"

const MIN_INTERVAL_MS = 10 * 60 * 1000

/**
 * POST /sedra/app/admin/backups/run — encrypted on-demand database backup (super admin).
 * Idempotent in practice: refuses while a backup is running or if one finished in the last 10 minutes
 * (returns 409 with the last run), so repeated taps never create duplicate backups.
 */
export const POST = appRoute({ superAdmin: true, limit: 5 }, async (req) => {
  if (!backupConfigured()) throw new FouladError("conflict", "Backups are not configured")
  const [last] = await (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE).listJobRuns({ name: "database-backup" }, { take: 1 })
  if (last?.status === "running" && Date.now() - new Date(last.last_started_at).getTime() < 30 * 60 * 1000) throw new FouladError("conflict", "A backup is already running", { last_started_at: last.last_started_at })
  if (last?.status === "succeeded" && last.last_finished_at && Date.now() - new Date(last.last_finished_at).getTime() < MIN_INTERVAL_MS) throw new FouladError("conflict", "A backup finished less than 10 minutes ago", { last_finished_at: last.last_finished_at, details: last.details })
  let result: any
  await withHeartbeat(req.scope, "database-backup", async (mem) => (result = await runBackup(mem)))
  return { ok: true, backup: result }
})
