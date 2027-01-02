import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../lib/foulad/http"
import { FouladError } from "../../../../../lib/foulad/errors"
import { backupConfigured, runBackup } from "../../../../../lib/foulad/backup"
import { withHeartbeat } from "../../../../../lib/foulad/jobs"
import { adminActor, requirePlatformAdmin } from "../../_helpers"

/** POST /admin/foulad/backups/run — on-demand backup (e.g. before a risky deploy). Platform admins only. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    requirePlatformAdmin(await adminActor(req))
    if (!backupConfigured()) throw new FouladError("conflict", "Backups are not configured")
    let result: any
    await withHeartbeat(req.scope, "database-backup", async (mem) => (result = await runBackup(mem)))
    res.json(result)
  } catch (e) {
    sendError(res, e)
  }
}
