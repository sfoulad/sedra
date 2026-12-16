import { Module } from "@medusajs/framework/utils"
import AiExecutionModuleService from "./service"

/**
 * Native AI execution (docs/native-ai-execution.md): the usage ledger and the platform execution control
 * (kill switch, allow-list of internal test businesses, credits, ceilings, suspension). No model calls happen here.
 */
export const AI_EXECUTION_MODULE = "foulad_ai_execution"

export default Module(AI_EXECUTION_MODULE, { service: AiExecutionModuleService })
