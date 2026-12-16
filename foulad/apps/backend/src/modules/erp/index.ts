import { Module } from "@medusajs/framework/utils"
import ErpModuleService from "./service"

/** Core to ERP integration: per-business ERP mapping and provisioning state, and the financial event outbox (ADR 0021). */
export const ERP_MODULE = "foulad_erp"

export default Module(ERP_MODULE, { service: ErpModuleService })
