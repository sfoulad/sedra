import { scheduledJob, scheduledJobsDisabled } from "../jobs"

describe("SEDRA_DISABLE_SCHEDULED_JOBS (test-only switch for the scheduler's calls)", () => {
  const saved = { flag: process.env.SEDRA_DISABLE_SCHEDULED_JOBS, node: process.env.NODE_ENV }
  afterEach(() => {
    for (const [k, v] of [["SEDRA_DISABLE_SCHEDULED_JOBS", saved.flag], ["NODE_ENV", saved.node]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it("is off unless set to 1 in a local runtime", () => {
    expect(scheduledJobsDisabled({ NODE_ENV: "test" })).toBe(false)
    expect(scheduledJobsDisabled({ NODE_ENV: "test", SEDRA_DISABLE_SCHEDULED_JOBS: "true" })).toBe(false)
    expect(scheduledJobsDisabled({ NODE_ENV: "test", SEDRA_DISABLE_SCHEDULED_JOBS: "1" })).toBe(true)
  })

  it("is ignored in a production runtime, so it can never switch the real schedule off", () => {
    expect(scheduledJobsDisabled({ NODE_ENV: "production", SEDRA_DISABLE_SCHEDULED_JOBS: "1" })).toBe(false)
    expect(scheduledJobsDisabled({ SEDRA_DISABLE_SCHEDULED_JOBS: "1" })).toBe(false)
    expect(scheduledJobsDisabled({ NODE_ENV: "test", RAILWAY_ENVIRONMENT: "production", SEDRA_DISABLE_SCHEDULED_JOBS: "1" })).toBe(false)
  })

  it("skips only the scheduler's call (a scheduling context), never a direct call", async () => {
    process.env.NODE_ENV = "test"
    process.env.SEDRA_DISABLE_SCHEDULED_JOBS = "1"
    const handler = jest.fn(async (..._args: any[]) => "ran")
    const job = scheduledJob(handler)
    expect(await job({}, { scheduledFor: new Date() })).toBeUndefined()
    expect(handler).not.toHaveBeenCalled()
    expect(await job({})).toBe("ran")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("runs the scheduler's call when the switch is off", async () => {
    process.env.NODE_ENV = "test"
    delete process.env.SEDRA_DISABLE_SCHEDULED_JOBS
    const handler = jest.fn(async (..._args: any[]) => "ran")
    expect(await scheduledJob(handler)({}, { scheduledFor: new Date() })).toBe("ran")
  })
})
