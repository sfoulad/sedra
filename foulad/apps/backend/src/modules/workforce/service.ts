import { MedusaService } from "@medusajs/framework/utils"
import { WorkforceSkillSetting } from "./models/skill-setting"
import { WorkforceEpisode } from "./models/episode"
import { WorkforceRun } from "./models/run"
import { WorkforceAction } from "./models/action"

class WorkforceModuleService extends MedusaService({ WorkforceSkillSetting, WorkforceEpisode, WorkforceRun, WorkforceAction }) {}

export default WorkforceModuleService
