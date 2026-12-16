import fs from "node:fs"
import path from "node:path"

/**
 * Every file in src/jobs is a Medusa scheduled job: Medusa registers it only if it exports a default handler and a
 * config with a name and a schedule. The test server switches the scheduler's calls off (SEDRA_DISABLE_SCHEDULED_JOBS,
 * see lib/foulad/jobs.ts) while the production default keeps every job on, so this proves each one is still registered.
 */
const dir = path.resolve(__dirname, "../../../jobs")
const files = fs.readdirSync(dir).filter((f) => /\.ts$/.test(f))

describe("src/jobs registration", () => {
  it("finds the jobs", () => {
    expect(files.length).toBeGreaterThan(10)
  })

  const names = new Map<string, string>()
  it.each(files)("%s exports a default handler and a config with a name and a schedule", (file) => {
    const mod = require(path.join(dir, file))
    expect(typeof mod.default).toBe("function")
    expect(typeof mod.config?.name).toBe("string")
    expect(mod.config.name.length).toBeGreaterThan(0)
    expect(typeof mod.config.schedule).toBe("string")
    expect(mod.config.schedule.trim().split(/\s+/)).toHaveLength(5)
    expect(names.get(mod.config.name)).toBeUndefined()
    names.set(mod.config.name, file)
  })
})
