import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { disableLegacyPushDevices, sanitizedReason } from "../lib/foulad/push-devices"

/**
 * One-time data migration (fail closed for #401): disable every enabled push device that has no session_id. Devices
 * registered before push tokens were bound to a session cannot be tied to a live sign-in, so a person who signed out on
 * such a phone would otherwise keep receiving private merchant notifications. A live app re-registers its token on every
 * launch and after every sign-in (confirmed by the app team), which binds it to its session and re-enables it, so the
 * only effect on a live device is a short gap until its next launch.
 *
 * The send guard (pushDevicesFor) also refuses rows with no session link, so this script is not what protects people:
 * it makes the stored state match. Idempotent. Logs counts only, never tokens. Does not fail a deploy; if it cannot run
 * the guard still holds, and the error is logged with a sanitized reason.
 */
export default async function disableLegacyPushDevicesScript({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const n = await disableLegacyPushDevices(container)
    logger.info(`[sedra] legacy push devices without a session link disabled: ${n}`)
  } catch (e: any) {
    logger.error(`[sedra] legacy push device cleanup failed: ${sanitizedReason(e)}`)
  }
}
