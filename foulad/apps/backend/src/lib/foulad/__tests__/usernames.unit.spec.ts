import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { checkUsername, claimUsername, foldUsername, getMyUsername, lookupUsername, setDiscoverable, validateUsername } from "../usernames"

function container() {
  const rows: any[] = []
  let n = 0
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => r[k] === v)
  const svc = {
    listUsernames: async (f: any) => rows.filter((r) => match(r, f)),
    createUsernames: async (d: any) => { rows.push({ id: `unm${++n}`, held_until: null, previous_owner_id: null, ...d }) },
    updateUsernames: async (d: any) => { Object.assign(rows.find((r) => r.id === d.id), d) },
  }
  return { rows, c: { resolve: (k: string) => (k === APP_ACCESS_MODULE ? svc : undefined) } as any }
}
const name = async () => "Sam"

describe("usernames", () => {
  it("validates length, script mixing, dots and reserved words", () => {
    expect(validateUsername("ab")).toMatchObject({ ok: false, reason: "invalid" })
    expect(validateUsername("abc.def_1")).toMatchObject({ ok: true })
    expect(validateUsername("a..b")).toMatchObject({ ok: false })
    expect(validateUsername(".abc")).toMatchObject({ ok: false })
    expect(validateUsername("abcمرحبا")).toMatchObject({ ok: false, reason: "invalid" })
    expect(validateUsername("Support")).toMatchObject({ ok: false, reason: "reserved" })
    expect(validateUsername("مريم")).toMatchObject({ ok: false, reason: "reserved" })
    expect(validateUsername("محمد١٢")).toMatchObject({ ok: true })
  })
  it("folds Arabic variants for uniqueness", () => {
    expect(foldUsername("أحمد")).toBe(foldUsername("احمد"))
    expect(foldUsername("مدرسة")).toBe(foldUsername("مدرسه"))
  })
  it("one owner per name, case-insensitive; a second person gets taken", async () => {
    const { c } = container()
    await claimUsername(c, "person", "u1", "Sam_One")
    expect(await checkUsername(c, "person", "u2", "sam_one")).toEqual({ available: false, reason: "taken" })
    await expect(claimUsername(c, "person", "u2", "SAM_ONE")).rejects.toMatchObject({ details: { reason: "taken" } })
  })
  it("changes at most once every 30 days and holds the released name", async () => {
    const { c, rows } = container()
    await claimUsername(c, "person", "u1", "first_name")
    await expect(claimUsername(c, "person", "u1", "second_name")).rejects.toMatchObject({ details: { reason: "too_soon" } })
    rows[0].claimed_at = new Date(Date.now() - 31 * 864e5)
    await claimUsername(c, "person", "u1", "second_name")
    expect((await getMyUsername(c, "person", "u1")).username).toBe("second_name")
    expect(await checkUsername(c, "person", "u2", "first_name")).toEqual({ available: false, reason: "taken" })
    rows.find((r) => r.key === "first_name").held_until = new Date(Date.now() - 1000)
    expect(await checkUsername(c, "person", "u2", "first_name")).toEqual({ available: true })
  })
  it("lookup is exact, reveals name and type only, and hides opted-out and unknown names alike", async () => {
    const { c } = container()
    await claimUsername(c, "person", "u1", "findme")
    expect(await lookupUsername(c, "looker1", "FindMe", name)).toEqual({ username: "findme", display_name: "Sam", type: "person" })
    await setDiscoverable(c, "person", "u1", false)
    await expect(lookupUsername(c, "looker1", "findme", name)).rejects.toMatchObject({ code: "not_found" })
    await expect(lookupUsername(c, "looker1", "nobody_here", name)).rejects.toMatchObject({ code: "not_found" })
  })
  it("limits lookups to 30 per hour per person", async () => {
    const { c } = container()
    for (let i = 0; i < 30; i++) await lookupUsername(c, "heavy", "nobody_here", name).catch(() => {})
    await expect(lookupUsername(c, "heavy", "nobody_here", name)).rejects.toMatchObject({ code: "rate_limited" })
  })
})
