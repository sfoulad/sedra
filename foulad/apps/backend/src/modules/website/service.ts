import { MedusaService } from "@medusajs/framework/utils"
import { Website } from "./models/site"
import { WebsiteVersion } from "./models/version"
import { Domain } from "./models/domain"
import { MediaAsset } from "./models/media-asset"
import { PlatformMedia } from "./models/platform-media"
import { ThemeFavourite } from "./models/theme-favourite"
import { WebsiteSchedule } from "./models/schedule"

class WebsiteModuleService extends MedusaService({ Website, WebsiteVersion, Domain, MediaAsset, PlatformMedia, ThemeFavourite, WebsiteSchedule }) {}

export default WebsiteModuleService
