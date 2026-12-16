import { MedusaService } from "@medusajs/framework/utils"
import { CalendarEvent } from "./models/event"
import { CalendarOccurrence } from "./models/occurrence"
import { CalendarPreference } from "./models/preference"

class CommerceCalendarModuleService extends MedusaService({ CalendarEvent, CalendarOccurrence, CalendarPreference }) {}

export default CommerceCalendarModuleService
