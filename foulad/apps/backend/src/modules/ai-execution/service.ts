import { MedusaService } from "@medusajs/framework/utils"
import { AiRun } from "./models/run"
import { AiExecutionControl } from "./models/control"
import { AiDeviceUsage } from "./models/device-usage"

class AiExecutionModuleService extends MedusaService({ AiRun, AiExecutionControl, AiDeviceUsage }) {}

export default AiExecutionModuleService
