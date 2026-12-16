import { Module } from "@medusajs/framework/utils"
import HelpdeskModuleService from "./service"

export const HELPDESK_MODULE = "foulad_helpdesk"

export default Module(HELPDESK_MODULE, { service: HelpdeskModuleService })
