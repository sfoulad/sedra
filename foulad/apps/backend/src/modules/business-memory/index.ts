import { Module } from "@medusajs/framework/utils"
import BusinessMemoryModuleService from "./service"

/** Sedra AI Business Partner: persistent business memory, objectives, decisions and the continuity log. */
export const BUSINESS_MEMORY_MODULE = "foulad_business_memory"

export default Module(BUSINESS_MEMORY_MODULE, { service: BusinessMemoryModuleService })
