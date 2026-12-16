import fs from "fs"
import path from "path"
import { SPECIALIST_DEFAULTS, SPECIALIST_KEYS, availabilityOf, identityOf, visualPresence, type OfficeSettings } from "../specialist-identity"
import { SPECIALISTS, specialistForCapability, specialistForNotification } from "../office"
import { senderFrom } from "../notification-meta"
import { ROLE_FOR_KIND } from "../customer-requests"

/**
 * Specialist identity alignment (owner decision 2026-12-02): permanent default identities, routing by stable key only,
 * availability rules, and untouched merchant personalisation. Pure unit tests, no database.
 */
const deepFreeze = <T>(o: T): T => { Object.values(o as any).forEach((v) => v && typeof v === "object" && deepFreeze(v)); return Object.freeze(o) }

describe("default identities", () => {
  it("maps each key to the owner's permanent name and role title (en and ar)", () => {
    const table = Object.fromEntries(SPECIALIST_DEFAULTS.map((d) => [d.key, [d.default_name.en, d.default_name.ar, d.role.en, d.role.ar]]))
    expect(table).toEqual({
      manager: ["Khalid", "خالد", "Business Operations Manager", "مدير العمليات"],
      sales: ["Sara", "سارة", "Sales", "المبيعات"],
      finance: ["Zain", "زين", "Finance", "المالية"],
      inventory: ["Ali", "علي", "Operations & Inventory", "العمليات والمخزون"],
      support: ["Maryam", "مريم", "Customer Support", "دعم العملاء"],
      marketing: ["Noor", "نور", "Marketing", "التسويق"],
    })
    expect([...SPECIALIST_KEYS].sort()).toEqual(["finance", "inventory", "manager", "marketing", "sales", "support"])
  })

  it("keeps Maryam on support and Noor on marketing in every Core registry", () => {
    expect(SPECIALISTS.find((s) => s.name.en === "Maryam")?.key).toBe("support")
    expect(SPECIALISTS.find((s) => s.name.en === "Noor")?.key).toBe("marketing")
    expect(senderFrom("support", null).display_name).toBe("Maryam")
    expect(senderFrom("marketing", null).display_name).toBe("Noor")
    // D6 campaign opportunities ("Noor recommendation") are attributed to key marketing (module import needs the DB scope, so read the source)
    expect(fs.readFileSync(path.join(__dirname, "..", "campaign-opportunities.ts"), "utf8")).toMatch(/export const SPECIALIST = "marketing" as const/)
    expect(ROLE_FOR_KIND.return).toBe("support")
    expect(specialistForCapability("campaigns.create")).toBe("marketing")
    expect(specialistForNotification({ type: "customer_request", kind: "return" })).toBe("support")
  })
})

describe("no name-based routing", () => {
  const rename: OfficeSettings = { specialists: { support: { display_name: "Noor" }, marketing: { display_name: "Maryam" }, manager: { display_name: "Sara" } } }

  it("renaming specialists (even swapping the defaults) changes display only, never the key a thing routes to", () => {
    const before = ["campaigns.create", "website.publish", "orders.refund", "customers.update", "catalog.products.update", "something.else"].map(specialistForCapability)
    const notif = [{ type: "customer_request", kind: "return" }, { type: "customer_request", kind: "cancel" }, { type: "order" }, { type: "approval", capability: "promotions.create" }].map(specialistForNotification)
    const sup = identityOf("ten_a", SPECIALIST_DEFAULTS.find((d) => d.key === "support")!, rename)
    const mkt = identityOf("ten_a", SPECIALIST_DEFAULTS.find((d) => d.key === "marketing")!, rename)
    expect([sup.key, sup.name.en, mkt.key, mkt.name.en]).toEqual(["support", "Noor", "marketing", "Maryam"])
    expect(senderFrom("support", "ten_a", rename)).toMatchObject({ key: "support", display_name: "Noor" })
    // Routing functions take no personalisation input at all, so the same calls give the same keys.
    expect(["campaigns.create", "website.publish", "orders.refund", "customers.update", "catalog.products.update", "something.else"].map(specialistForCapability)).toEqual(before)
    expect([{ type: "customer_request", kind: "return" }, { type: "customer_request", kind: "cancel" }, { type: "order" }, { type: "approval", capability: "promotions.create" }].map(specialistForNotification)).toEqual(notif)
    expect(before).toEqual(["marketing", "marketing", "finance", "support", "inventory", "manager"])
    expect(notif).toEqual(["support", "sales", "sales", "marketing"])
  })

  it("no production source compares or routes on a default specialist name literal", () => {
    const root = path.join(__dirname, "..", "..", "..") // src
    const NAME = /["'`](Khalid|Sara|Zain|Ali|Maryam|Noor|خالد|سارة|زين|علي|مريم|نور)["'`]/
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) { if (e.name !== "__tests__" && e.name !== "migrations") walk(p); continue }
        if (!p.endsWith(".ts") || p.endsWith("lib/foulad/specialist-identity.ts")) continue
        fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => { if (!/^\s*(\*|\/\/|\/\*)/.test(line) && NAME.test(line)) hits.push(`${path.relative(root, p)}:${i + 1}`) })
      }
    }
    walk(root)
    expect(hits).toEqual([])
  })
})

describe("availability and presence", () => {
  it("every specialist is reachable 24/7; only the manager's visual presence follows business hours", () => {
    for (const k of SPECIALIST_KEYS) expect(availabilityOf(k).reachable).toBe("24/7")
    expect(availabilityOf("manager")).toEqual({ reachable: "24/7", visual_presence: "business_hours" })
    for (const k of SPECIALIST_KEYS.filter((x) => x !== "manager")) expect(availabilityOf(k).visual_presence).toBe("always")
  })

  it("manager is out_of_hours only when the business is outside its configured hours; others are always in the office", () => {
    expect(visualPresence("manager", true)).toBe("in_office")
    expect(visualPresence("manager", false)).toBe("out_of_hours")
    expect(visualPresence("manager", null)).toBe("in_office") // no configured hours: never guessed
    for (const k of SPECIALIST_KEYS.filter((x) => x !== "manager")) for (const w of [true, false, null]) expect(visualPresence(k, w)).toBe("in_office")
  })

  it("without a structured hours setting (none exists until Build 17) Khalid is in the office 24/7", () => expect(visualPresence("manager", null)).toBe("in_office"))

  it("identities carry the availability rule", () => {
    expect(identityOf("ten_a", SPECIALIST_DEFAULTS[0], null).availability).toEqual(availabilityOf("manager"))
  })

  it("Core has no break, away or random-activity simulation", () => {
    const root = path.join(__dirname, "..", "..", "..")
    const BAD = /\b(on_break|coffee|lunch_break|away_state|random_activity)\b|Math\.random\(\)[^\n]*(specialist|office|presence)/i
    const hits: string[] = []
    for (const f of ["lib/foulad/office.ts", "lib/foulad/capabilities/office.ts", "lib/foulad/capabilities/workforce.ts", "lib/foulad/specialist-identity.ts", "jobs/living-office.ts"]) {
      if (BAD.test(fs.readFileSync(path.join(root, f), "utf8"))) hits.push(f)
    }
    expect(hits).toEqual([])
  })
})

describe("merchant personalisation is untouched", () => {
  it("overrides resolve from the stored office JSON without being modified or copied; defaults are never written into it", () => {
    const office = deepFreeze({ specialists: { support: { display_name: "Fatima", palette: { skin: 2, hair_style: "hijab" } }, inventory: { display_name: "Ali Custom" } }, seasonal_decorations: true, revision: 7 }) as OfficeSettings
    const snapshot = JSON.stringify(office)
    const sup = identityOf("ten_a", SPECIALIST_DEFAULTS.find((d) => d.key === "support")!, office)
    const inv = identityOf("ten_a", SPECIALIST_DEFAULTS.find((d) => d.key === "inventory")!, office)
    expect(sup).toMatchObject({ display_name: "Fatima", customised: true, palette: { skin: 2, hair_style: "hijab" } })
    expect(inv).toMatchObject({ display_name: "Ali Custom", name: { en: "Ali Custom", ar: "Ali Custom" }, role: { en: "Operations & Inventory" }, customised: true })
    expect(JSON.stringify(office)).toBe(snapshot)
  })

  it("adds no migration, no stored-data write and no name field to the stored shape", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "specialist-identity.ts"), "utf8")
    expect(src).not.toMatch(/createWorkspaceSettings|updateWorkspaceSettings|upsertWorkspaceSettings/)
  })
})
