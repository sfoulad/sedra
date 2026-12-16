jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { getSkill, listSkills } from "../workforce"
import { WORKFORCE_DEFAULTS_VERSION, WORKFORCE_DEFAULT_SKILLS, SAFE_INTERNAL_WRITES, defaultFor, defaultOnEntries, defaultProblems, defaultSource, isDefaultSource } from "../workforce/defaults"
import { getCapability } from "../registry"

describe("Living Workforce default skill configuration", () => {
  it("is consistent: every registered skill is classified, only safe skills are on, safe skills are read-only or internal writes", () => {
    expect(defaultProblems()).toEqual([])
  })

  it("is versioned, and the source label is 'default vN'", () => {
    expect(WORKFORCE_DEFAULTS_VERSION).toBe(1)
    expect(defaultSource()).toBe("default v1")
    expect(defaultSource(2)).toBe("default v2")
    expect(isDefaultSource("default v1")).toBe(true)
    expect(isDefaultSource("user_01ABC")).toBe(false)
    expect(isDefaultSource(null)).toBe(false)
  })

  it("classifies every wave-1 and D12 skill as safe and on (none moves money or contacts customers)", () => {
    const keys = listSkills().map((s) => s.key).filter((k) => !k.startsWith("test."))
    expect(keys.sort()).toEqual(WORKFORCE_DEFAULT_SKILLS.map((d) => d.skill_key).sort())
    for (const d of WORKFORCE_DEFAULT_SKILLS) {
      expect(d.classification).toBe("safe")
      expect(d.default).toBe("on")
      expect(d.reason.length).toBeGreaterThan(20)
    }
  })

  it("sensitive skills are never auto-enabled: a sensitive entry that is 'on', or a skill with a non-read capability, fails the consistency check", () => {
    const base = WORKFORCE_DEFAULT_SKILLS[0]
    const entries = WORKFORCE_DEFAULT_SKILLS as any[]
    try {
      entries.push({ ...base, skill_key: "finance.unpaid_followup", classification: "sensitive", default: "on" })
      expect(defaultProblems().join(" ")).toMatch(/listed twice/)
      expect(defaultProblems().join(" ")).toMatch(/sensitive skill must be off or propose_only/)
    } finally { entries.pop() }
    // A safe skill whose capability is not a read and not an allowed internal write is not safe.
    const skill = getSkill("inventory.stock_watch")!
    const original = skill.capabilities
    try {
      ;(skill as any).capabilities = [...original, "payments.record"]
      expect(defaultProblems().join(" ")).toMatch(/payments\.record is not read-only/)
    } finally { (skill as any).capabilities = original }
    expect(defaultProblems()).toEqual([])
  })

  it("an unclassified skill is never switched on and is reported", () => {
    const entries = WORKFORCE_DEFAULT_SKILLS as any[]
    const removed = entries.splice(0, 1)[0]
    try {
      expect(defaultFor(removed.skill_key)).toBeNull()
      expect(defaultOnEntries().map((d) => d.skill_key)).not.toContain(removed.skill_key)
      expect(defaultProblems().join(" ")).toMatch(new RegExp(`${removed.skill_key.replace(".", "\\.")}: registered but not classified`))
    } finally { entries.unshift(removed) }
  })

  it("safe skills do only reads plus task creation, and never the optional AI step by default", () => {
    for (const d of defaultOnEntries()) {
      const s = getSkill(d.skill_key)!
      for (const name of s.capabilities) {
        const cap = getCapability(name)!
        expect(cap.action === "read" || (SAFE_INTERNAL_WRITES as readonly string[]).includes(name)).toBe(true)
        expect(cap.humanApproval).toBeFalsy()
      }
      expect(["managers_and_owners", "owners", undefined]).toContain(s.notify)
      if (s.params.ai_assist) expect(s.params.ai_assist.default).toBe(false)
      expect(d.params?.ai_assist).toBeUndefined()
    }
  })

  it("changing a skill's settings stays a manager's act: the configure capability is unchanged (people only, manager+)", () => {
    const cap = getCapability("workforce.skills.configure")!
    expect(cap.minRole).toBe("manager")
    expect(cap.humanOnly).toBe(true)
  })
})
