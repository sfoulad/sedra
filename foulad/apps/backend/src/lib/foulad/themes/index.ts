import { loadManifests, latestOf, type ThemeManifestT } from "./manifest"
import sedra1 from "./manifests/sedra/1.json"
import retail1 from "./manifests/retail/1.json"
import services1 from "./manifests/services/1.json"
import salon1 from "./manifests/salon/1.json"
import boutique1 from "./manifests/boutique/1.json"
import cafe1 from "./manifests/cafe/1.json"
import noir1 from "./manifests/noir/1.json"
import hybrid1 from "./manifests/hybrid/1.json"
import essential1 from "./manifests/essential/1.json"
import editorial1 from "./manifests/editorial/1.json"
import market1 from "./manifests/market/1.json"
import catalogueJson from "./catalogue.json"

/**
 * Every released theme manifest, in catalogue order. To release a theme or a new version, add its JSON file under
 * manifests/<id>/<version>.json and list it here; never edit a released file (versions are immutable).
 */
export const MANIFESTS: ThemeManifestT[] = loadManifests([
  { file: "retail/1.json", data: retail1 },
  { file: "services/1.json", data: services1 },
  { file: "salon/1.json", data: salon1 },
  { file: "boutique/1.json", data: boutique1 },
  { file: "cafe/1.json", data: cafe1 },
  { file: "noir/1.json", data: noir1 },
  { file: "hybrid/1.json", data: hybrid1 },
  // Theme Store v1 (2026-12-08).
  { file: "essential/1.json", data: essential1 },
  { file: "editorial/1.json", data: editorial1 },
  { file: "market/1.json", data: market1 },
  // The platform default (2026-12-02), the theme every new business starts from. Listed after the earlier themes so their
  // order in website.schema never changes (Sedra Apple decodes it); the Theme Store lists the default first.
  { file: "sedra/1.json", data: sedra1 },
])

/** Theme Store collections (display data) and how long a release counts as new. */
export const CATALOGUE = catalogueJson as { version: number; collections: { id: string; kind: string; name: { en: string; ar: string } }[]; new_days: number }

/** The newest version of each theme. */
export const LATEST: ThemeManifestT[] = latestOf(MANIFESTS)

/** A theme manifest by id, at a given version (default: the newest). */
export function manifestOf(id: string, version?: number | null): ThemeManifestT | undefined {
  if (version == null) return LATEST.find((m) => m.id === id)
  return MANIFESTS.find((m) => m.id === id && m.version === version)
}

export * from "./manifest"
export * from "./resolver"
export * from "./starter"
export * from "./presets"
