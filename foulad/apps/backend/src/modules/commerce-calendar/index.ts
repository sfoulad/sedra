import { Module } from "@medusajs/framework/utils"
import CommerceCalendarModuleService from "./service"

export const COMMERCE_CALENDAR_MODULE = "foulad_commerce_calendar"

export default Module(COMMERCE_CALENDAR_MODULE, { service: CommerceCalendarModuleService })
