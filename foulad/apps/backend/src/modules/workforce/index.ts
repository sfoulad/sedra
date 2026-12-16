import { Module } from "@medusajs/framework/utils"
import WorkforceModuleService from "./service"

/** Living Workforce engine state: skill settings, threshold episodes and the run history (lib/foulad/workforce). */
export const WORKFORCE_MODULE = "foulad_workforce"

export default Module(WORKFORCE_MODULE, { service: WorkforceModuleService })
