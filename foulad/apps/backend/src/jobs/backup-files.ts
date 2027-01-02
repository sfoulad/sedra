import type { MedusaContainer } from "@medusajs/framework/types"
import { fileBackupConfigured, runFileBackup } from "../lib/foulad/file-backup"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"

/** Daily encrypted copy of the media bucket at 03:10 Asia/Bahrain (00:10 UTC). Off unless its variables are set. */
async function backupFiles(container: MedusaContainer) {
  if (!fileBackupConfigured()) return
  await withHeartbeat(container, "file-backup", () => runFileBackup())
}

export default scheduledJob(backupFiles)

export const config = { name: "foulad-file-backup", schedule: "10 0 * * *" }
