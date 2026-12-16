import { refusal } from "../../../scripts/qa-local-shoppers"

const local = { NODE_ENV: "development", DATABASE_URL: "postgres://u:p@127.0.0.1:5432/sedra_qa_run" } as NodeJS.ProcessEnv

describe("qa-local-shoppers refusal", () => {
  it("runs only in a local development runtime against a local database", () => {
    expect(refusal(local)).toBeNull()
    expect(refusal({ ...local, NODE_ENV: "test" })).toBeNull()
  })

  it("refuses production runtimes (NODE_ENV, unset NODE_ENV, Railway deployment variables)", () => {
    expect(refusal({ ...local, NODE_ENV: "production" })).toMatch(/production/)
    expect(refusal({ DATABASE_URL: local.DATABASE_URL } as NodeJS.ProcessEnv)).toMatch(/production/)
    expect(refusal({ ...local, RAILWAY_ENVIRONMENT: "production" })).toMatch(/production/)
  })

  it("refuses a database that is not on this machine", () => {
    expect(refusal({ ...local, DATABASE_URL: "postgres://u:p@db.example.com:5432/x" })).toMatch(/not a database on this machine/)
    expect(refusal({ ...local, DATABASE_URL: "nonsense" })).toMatch(/not a URL/)
  })
})
