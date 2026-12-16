/**
 * The website schema contract that Sedra-Apple Builds 12-15 decode strictly (Swift Codable: a missing required field
 * or a wrong type fails the whole decode; unknown fields are ignored). Mirrors the spec's binding constraint
 * (intelligent-commerce-engine.md section 1): format_version, animations[String], feature_icons[String],
 * fonts{latin[],arabic[]}, themes[] with id, name, modules[String], sections[String], and optional description,
 * layout, version (Int), defaults{colors, radius, font_latin, font_arabic}. Test helper only.
 */
type Decoded = { format_version: number; themes: { id: string; name: string; modules: string[]; sections: string[] }[] }

const fail = (path: string, want: string, v: unknown): never => { throw new Error(`Apple decode failed at ${path}: expected ${want}, got ${v === null ? "null" : Array.isArray(v) ? "array" : typeof v}`) }
const str = (v: unknown, p: string) => (typeof v === "string" ? v : fail(p, "String", v))
const int = (v: unknown, p: string) => (typeof v === "number" && Number.isInteger(v) ? v : fail(p, "Int", v))
const strs = (v: unknown, p: string) => (Array.isArray(v) ? v.map((x, i) => str(x, `${p}[${i}]`)) : fail(p, "[String]", v))
const obj = (v: unknown, p: string) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : fail(p, "object", v))
/** Swift optionals: absent or null is fine; present must have the right type. */
const opt = <T>(v: unknown, f: (v: unknown) => T) => (v === undefined || v === null ? undefined : f(v))

export function appleDecodeSchema(raw: unknown): Decoded {
  const o = obj(raw, "$")
  const format_version = int(o.format_version, "$.format_version")
  strs(o.animations, "$.animations")
  strs(o.feature_icons, "$.feature_icons")
  const fonts = obj(o.fonts, "$.fonts")
  strs(fonts.latin, "$.fonts.latin")
  strs(fonts.arabic, "$.fonts.arabic")
  if (!Array.isArray(o.themes)) fail("$.themes", "[Theme]", o.themes)
  const themes = (o.themes as unknown[]).map((t, i) => {
    const p = `$.themes[${i}]`
    const x = obj(t, p)
    opt(x.description, (v) => str(v, `${p}.description`))
    opt(x.layout, (v) => str(v, `${p}.layout`))
    opt(x.version, (v) => int(v, `${p}.version`))
    opt(x.defaults, (v) => {
      const d = obj(v, `${p}.defaults`)
      opt(d.colors, (c) => Object.entries(obj(c, `${p}.defaults.colors`)).forEach(([k, s]) => str(s, `${p}.defaults.colors.${k}`)))
      for (const k of ["radius", "font_latin", "font_arabic"]) opt(d[k], (s) => str(s, `${p}.defaults.${k}`))
    })
    return { id: str(x.id, `${p}.id`), name: str(x.name, `${p}.name`), modules: strs(x.modules, `${p}.modules`), sections: strs(x.sections, `${p}.sections`) }
  })
  return { format_version, themes }
}
